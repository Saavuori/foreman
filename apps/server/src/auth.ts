import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

/**
 * How callers of `/api/*` and `/mcp` are identified.
 * - `none`: everyone is the local user and may edit (loopback only; `main.ts` enforces that).
 * - `token`: a bearer token; the edit token may edit, the view token may only look.
 * - `easyauth`: Azure Container Apps (or App Service) built-in sign-in sits in front and passes the
 *   signed-in person in `X-MS-CLIENT-PRINCIPAL*` headers, with their Entra app roles. The platform
 *   is set to allow anonymous requests, so Foreman decides: no person and no token is a 401 that
 *   tells the UI where to sign in. Bearer tokens still work, for MCP clients.
 */
export type AuthMode = "none" | "token" | "easyauth";

export interface AuthOptions {
    mode: AuthMode;
    /** Bearer token that may edit (`FOREMAN_TOKEN`). */
    token?: string;
    /** Bearer token that may only look (`FOREMAN_VIEW_TOKEN`). */
    viewToken?: string;
}

/** Entra app role values. Assign them to groups in the enterprise application. */
export const EDITOR_ROLE = "Foreman.Editor";
export const VIEWER_ROLE = "Foreman.Viewer";

export type Access = { ok: true; canEdit: boolean; person?: { name: string; objectId?: string } } | { ok: false; status: 401 | 403; error: string; signIn?: string };

/** The platform's sign-in page for Microsoft Entra. The UI goes there on a 401 and comes back to `post_login_redirect_uri`. */
export const SIGN_IN_URL = "/.auth/login/aad";

export const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const ROLE_CLAIMS = new Set(["roles", "role", "http://schemas.microsoft.com/ws/2008/06/identity/claims/role"]);
const NAME_CLAIMS = ["preferred_username", "name", "upn", "email", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn"];

interface ClientPrincipal {
    claims?: { typ?: string; val?: string }[];
    role_typ?: string;
}

/** Decode the platform's `X-MS-CLIENT-PRINCIPAL` header: base64 JSON with a `claims` array. */
export function readPrincipal(header: string | undefined): { roles: string[]; name?: string } | undefined {
    if (!header) return undefined;
    let parsed: ClientPrincipal;
    try {
        parsed = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    } catch {
        return undefined;
    }
    const claims = Array.isArray(parsed.claims) ? parsed.claims : [];
    const roleTypes = new Set(ROLE_CLAIMS);
    if (parsed.role_typ) roleTypes.add(parsed.role_typ);
    const roles = claims.filter((c) => c.typ && roleTypes.has(c.typ) && typeof c.val === "string").map((c) => c.val!);
    const name = NAME_CLAIMS.map((t) => claims.find((c) => c.typ === t)?.val).find((v) => !!v);
    return { roles, name };
}

const header = (req: FastifyRequest, name: string) => {
    const v = req.headers[name];
    return Array.isArray(v) ? v[0] : v;
};

/** Who is calling and whether they may edit. Applied to `/api/*` and `/mcp`. */
export function accessOf(req: FastifyRequest, options: AuthOptions): Access {
    const auth = header(req, "authorization") ?? "";
    if (options.token && safeEqual(auth, `Bearer ${options.token}`)) return { ok: true, canEdit: true };
    if (options.viewToken && safeEqual(auth, `Bearer ${options.viewToken}`)) return { ok: true, canEdit: false };

    if (options.mode === "none") return { ok: true, canEdit: true };
    if (options.mode === "token") return { ok: false, status: 401, error: "Missing or invalid bearer token" };

    // easyauth: the platform strips these headers from outside requests, so only it can set them.
    const principal = readPrincipal(header(req, "x-ms-client-principal"));
    if (!principal) return { ok: false, status: 401, error: "Not signed in. Reload the page to sign in, or send a bearer token.", signIn: SIGN_IN_URL };
    const name = header(req, "x-ms-client-principal-name") || principal.name || "unknown";
    const objectId = header(req, "x-ms-client-principal-id") || undefined;
    const person = { name, objectId };
    if (principal.roles.includes(EDITOR_ROLE)) return { ok: true, canEdit: true, person };
    if (principal.roles.includes(VIEWER_ROLE)) return { ok: true, canEdit: false, person };
    return { ok: false, status: 403, error: `${name} has no Foreman role. Ask the platform team to add you to the group for ${VIEWER_ROLE} or ${EDITOR_ROLE}.` };
}
