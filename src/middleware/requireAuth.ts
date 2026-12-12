import type { Request, Response, NextFunction } from "express";
import prisma from "../lib/prisma.ts";

// Guards a route: the request must carry a valid session whose user is still a
// member of the session's organization. On success it attaches `req.user` and
// `req.organizationId`, which every org-scoped query must filter by.
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId, organizationId } = req.session;

    if (!userId || !organizationId) {
      return res.status(401).json({
        error: {
          code: "UNAUTHENTICATED",
          message: "Please log in.",
        },
      });
    }

    // Re-check membership in the database; don't trust stale session data.
    const membership = await prisma.organizationMember.findUnique({
      where: {
        organizationId_userId: { organizationId, userId },
      },
      select: {
        role: true,
        organization: { select: { id: true, name: true, demoExpiresAt: true } },
        user: { select: { id: true, email: true } },
      },
    });

    if (!membership) {
      return req.session.destroy((error) => {
        if (error) return next(error);

        return res.status(401).json({
          error: {
            code: "SESSION_MEMBERSHIP_INVALID",
            message: "Your session is no longer valid. Please log in again.",
          },
        });
      });
    }

    req.user = {
      id: membership.user.id,
      email: membership.user.email,
      organizationId: membership.organization.id,
      organizationName: membership.organization.name,
      role: membership.role,
      demoExpiresAt: membership.organization.demoExpiresAt?.toISOString() ?? null,
    };
    req.organizationId = membership.organization.id;

    return next();
  } catch (error) {
    return next(error);
  }
}
