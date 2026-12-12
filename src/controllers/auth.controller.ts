import type {Request,Response ,NextFunction} from 'express';
import bcrypt from 'bcrypt';
import prisma from '../lib/prisma.ts';
import { createDemoWorkspace, deleteExpiredDemoWorkspaces } from '../services/demo-workspaces.ts';

export async function login(req: Request, res: Response, next: NextFunction) {
    try{
        const {email,password} = req.body ?? {};
        if(
            typeof email !== 'string' ||
            typeof password !== 'string' ||
            !email.trim() ||
            !password.trim()
        ){
            return res.status(400).json({
                error : {
                    code: 'INVALID_INPUT',
                    message : 'Email and password are required'},
            });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const user = await prisma.user.findUnique({
            where:{email:normalizedEmail},
            select:{
                id:true,
                email:true,
                passwordHash:true,
                memberships:{
                    select:{
                        organizationId:true,
                        role:true,
                        organization:{
                            select:{
                                id:true,
                                name:true,
                            },
                        },
                    },
                },
            },
        });

        if(!user || !(await bcrypt.compare(password,user.passwordHash))){
            return res.status(401).json({
                error:{
                    code:'INVALID_CREDENTIALS',
                    message:'Invalid email or password',
                },
            });
        }

        const membership = user.memberships[0];

        if(!membership) {
            return res.status(403).json({
                error:{
                    code:'NO_ORGANIZATION',
                    message:'This account has no organization memberships',
                }
            });
        }

        return startSession(req, res, next, 200, {
            id: user.id,
            email: user.email,
            organizationId: membership.organizationId,
            organizationName: membership.organization.name,
            role: membership.role,
        });

    }catch(error){
        next(error);
    }
}

// -----------------------register-----------------------
// Self-service sign-up: creates a new organization with the person as its
// owner, then logs them in. Every account gets its own organization, so a new
// user never sees anyone else's documents. Set ALLOW_SIGNUPS=false to close it.

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 8;
const PASSWORD_MAX_BYTES = 72; // bcrypt ignores anything past 72 bytes
const ORGANIZATION_NAME_MAX = 100;

function signupsEnabled() {
    return process.env.ALLOW_SIGNUPS?.trim().toLowerCase() !== "false";
}

export async function register(req: Request, res: Response, next: NextFunction) {
    try {
        if (!signupsEnabled()) {
            return res.status(403).json({
                error: { code: "SIGNUPS_DISABLED", message: "New sign-ups are closed. Ask an administrator for an account." },
            });
        }

        const { organizationName, email, password } = req.body ?? {};
        const fieldErrors: Record<string, string> = {};

        const orgName = typeof organizationName === "string" ? organizationName.trim().replace(/\s+/g, " ") : "";
        if (!orgName) fieldErrors.organizationName = "Enter your business or organization name.";
        else if (orgName.length > ORGANIZATION_NAME_MAX)
            fieldErrors.organizationName = `Use at most ${ORGANIZATION_NAME_MAX} characters.`;

        const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
        if (!normalizedEmail || normalizedEmail.length > 320 || !EMAIL_PATTERN.test(normalizedEmail))
            fieldErrors.email = "Enter a valid email address.";

        if (typeof password !== "string" || password.length < PASSWORD_MIN)
            fieldErrors.password = `Use at least ${PASSWORD_MIN} characters.`;
        else if (Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES)
            fieldErrors.password = `Use at most ${PASSWORD_MAX_BYTES} characters.`;
        else if (!password.trim())
            fieldErrors.password = "The password can't be only spaces.";

        if (Object.keys(fieldErrors).length > 0) {
            return res.status(400).json({
                error: { code: "INVALID_INPUT", message: "Please fix the highlighted fields.", fields: fieldErrors },
            });
        }

        const passwordHash = await bcrypt.hash(password as string, 12);

        let created;
        try {
            created = await prisma.$transaction(async (tx) => {
                const organization = await tx.organization.create({ data: { name: orgName } });
                const user = await tx.user.create({ data: { email: normalizedEmail, passwordHash } });
                await tx.organizationMember.create({
                    data: { organizationId: organization.id, userId: user.id, role: "owner" },
                });
                return { organization, user };
            });
        } catch (error) {
            // Unique email (the check and insert are one atomic step in the database)
            if ((error as { code?: string })?.code === "P2002") {
                return res.status(409).json({
                    error: {
                        code: "EMAIL_TAKEN",
                        message: "An account with this email already exists. Log in instead.",
                        fields: { email: "An account with this email already exists." },
                    },
                });
            }
            throw error;
        }

        return startSession(req, res, next, 201, {
            id: created.user.id,
            email: created.user.email,
            organizationId: created.organization.id,
            organizationName: created.organization.name,
            role: "owner",
        });
    } catch (error) {
        next(error);
    }
}

// -----------------------demo-----------------------
// One click, no form: a private demo workspace with sample invoices, deleted
// after 24 hours (services/demo-workspaces.ts). Set ALLOW_DEMO=false to close it.

function demoEnabled() {
    return process.env.ALLOW_DEMO?.trim().toLowerCase() !== "false";
}

export async function startDemo(req: Request, res: Response, next: NextFunction) {
    try {
        if (!demoEnabled()) {
            return res.status(403).json({
                error: { code: "DEMO_DISABLED", message: "The demo is switched off. Create an account instead." },
            });
        }

        // Tidy up workspaces whose time is up; never let that block the visitor.
        deleteExpiredDemoWorkspaces().catch((error) => console.error("Demo clean-up failed:", (error as Error).message));

        const workspace = await createDemoWorkspace();
        return startSession(req, res, next, 201, {
            id: workspace.user.id,
            email: workspace.user.email,
            organizationId: workspace.organization.id,
            organizationName: workspace.organization.name,
            role: "owner",
        });
    } catch (error) {
        next(error);
    }
}

// -----------------------session-----------------------
// Shared by login and register: a fresh session id (prevents session
// fixation), then the user + organization are stored server-side.

type SessionUser = {
    id: string;
    email: string;
    organizationId: string;
    organizationName: string;
    role: string;
};

function startSession(req: Request, res: Response, next: NextFunction, status: number, user: SessionUser) {
    req.session.regenerate((sessionError) => {
        if (sessionError) return next(sessionError);

        req.session.userId = user.id;
        req.session.organizationId = user.organizationId;

        req.session.save((saveError) => {
            if (saveError) return next(saveError);
            return res.status(status).json({ user });
        });
    });
}

// -----------------------logout-----------------------

export async function logout(req:Request,res:Response,next:NextFunction){
    try{
        req.session.destroy((error)=>{
            if(error){
                return next(error);
            }
            res.clearCookie('connect.sid',{
                path:'/',
                httpOnly:true,
                sameSite:'lax',
                secure:process.env.NODE_ENV === 'production'
            });
            return res.status(200).json({
                message:'Logged out successfully',
            });
        });
    }catch(error){
        next(error);
    }
}

// -----------------------me-----------------------
// Runs after requireAuth, which has already validated the session and
// re-checked the membership in the database.

export function me(req:Request,res:Response){
    return res.status(200).json({ user: req.user });
}
