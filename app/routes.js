/**
 * @file Route table. URLs come from the file names in app/routes/ (React
 * Router's "flat routes" convention):
 * - `.` in a file name becomes `/`: app.audits.jsx → /app/audits.
 * - `$name` is a URL parameter: app.audits_.$auditId.jsx → /app/audits/:auditId.
 * - A trailing `_` on a segment (`audits_`) stops the page from nesting inside
 *   the parent page's layout.
 * - app.jsx is the layout for every /app/* page; _index is the site root (/).
 * - `$` alone matches the rest of a path: auth.$.jsx → /auth/*.
 */
import { flatRoutes } from "@react-router/fs-routes";

export default flatRoutes();
