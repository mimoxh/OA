import { hitRateLimit } from "@/lib/ai/rate-limit";
import { authenticateCredential } from "@/lib/calendar/credentials";
import { exposedOaEvents, loadPreference, recentlyCancelled, toOutgoing } from "@/lib/calendar/exposure";
import { buildCalendar } from "@/lib/calendar/ics";
import { db } from "@/lib/db";

const HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" };
const CANCELLED_DAYS = 30;

/** 只读订阅：地址里的令牌就是凭据，可随时重置。无效、停用、已撤销都返回 404，不说明原因 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const token = (await params).token.replace(/\.ics$/, "");
  const user = await authenticateCredential(db, "ICS", token, { userAgent: req.headers.get("user-agent") });
  if (!user) return new Response(null, { status: 404, headers: HEADERS });
  if (hitRateLimit(`calendar-feed:${user.id}`, 60, 10 * 60_000)) return new Response(null, { status: 429, headers: { ...HEADERS, "Retry-After": "600" } });
  const [pref, events, cancelled] = await Promise.all([loadPreference(db, user.id), exposedOaEvents(db, user.id), recentlyCancelled(db, user.id, new Date(Date.now() - CANCELLED_DAYS * 86_400_000))]);
  const body = buildCalendar([...events, ...cancelled].map((e) => toOutgoing(e, pref)), "OA 日程");
  return new Response(body, { headers: { ...HEADERS, "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="oa.ics"' } });
}
