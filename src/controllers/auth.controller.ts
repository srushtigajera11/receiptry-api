import type {Request,Response ,NextFunction} from 'express';
import bcrypt from 'bcrypt';
import prisma from '../lib/prisma.ts';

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

        req.session.regenerate((sessionError)=>{
            if(sessionError){
                return next(sessionError);
            }

            req.session.userId = user.id;
            req.session.organizationId = membership.organizationId;

            req.session.save((saveError)=>{
                if(saveError){
                    return next(saveError);
                }
                return res.status(200).json({
                    user:{
                        id:user.id,
                        email:user.email,
                        organizationId:membership.organizationId,
                        organizationName:membership.organization.name,
                        role:membership.role,
                    },
                });
            });
        });

    }catch(error){
        next(error);
    }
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
