import type { MemberRole } from "@prisma/client";

// Set by the requireAuth middleware on every authenticated request.
export interface AuthUser {
  id: string;
  email: string;
  organizationId: string;
  organizationName: string;
  role: MemberRole;
  /** ISO time a one-click demo workspace is deleted; null for real organizations. */
  demoExpiresAt: string | null;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      organizationId?: string;
    }
  }
}
