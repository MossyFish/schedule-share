import { NextResponse } from "next/server";
import { verifyIdToken } from "@/lib/firebaseAdmin";
import { shortenLocation } from "@/lib/shortenLocation";

const DAY_CODE = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

const PROMPT =
  "This image is a screenshot of a weekly class schedule or timetable. " +
  "Identify every distinct class session, Monday through Friday only (classes never meet Saturday or Sunday). " +
  'Reply with ONLY a JSON array (no markdown, no other text) of objects shaped like {"day":"MO"|"TU"|"WE"|"TH"|"FR","start":"HH:MM" (24-hour),"end":"HH:MM" (24-hour),"title":"short course name","location":"building acronym, plus room number if there is one"}. ' +
  "For location, never write out the building's full name — only its short acronym/code, followed by the room number when one is given. " +
  'For example: "MC - Mathematics & Computer 4020" becomes "MC 4020"; "DWE - Douglas Wright Engineering 1502" becomes "DWE 1502"; "SJ1 - Classroom & Library Building" (no room number) becomes just "SJ1"; "STC - Science Teaching Complex" becomes just "STC". ' +
  "If a class meets on multiple days, include one object per day it meets. Estimate end time as 50 minutes after start if unclear.";

export async function POST(request) {
  const authHeader = request.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return NextResponse.json({ error: "Sign in required." }, { status: 401 });

  try {
    await verifyIdToken(token);
  } catch (e) {
    return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: "OpenRouter API key not configured on the server." }, { status: 500 });
  }

  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return NextResponse.json({ error: "Expected multipart form data with an image." }, { status: 400 });
  }
  const file = form.get("image");
  if (!file || typeof file === "string") {
    return NextResponse.json({ error: "No image provided." }, { status: 400 });
  }

  const mimeType = file.type || "image/jpeg";
  let base64;
  try {
    const buf = Buffer.from(await file.arrayBuffer());
    base64 = buf.toString("base64");
  } catch (e) {
    return NextResponse.json({ error: "Couldn't read that image file. Try a different one." }, { status: 400 });
  }

  // OpenRouter fronts whichever model OPENROUTER_MODEL names with one
  // OpenAI-compatible endpoint, so swapping providers later is an env var
  // change, not a rewrite of this route. Defaults to a :free vision model —
  // usable at a $0 balance, no card — since paid models fail outright with
  // no credits behind the key. The free lineup rotates on OpenRouter's own
  // schedule; if this one's retired, swap in another from
  // openrouter.ai/collections/free-models that lists image input support.
  const model = process.env.OPENROUTER_MODEL || "inclusionai/ling-3.0-flash-vl:free";
  const url = "https://openrouter.ai/api/v1/chat/completions";

  let orRes;
  try {
    orRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        // OpenRouter's own dashboard attributes usage by these; harmless to
        // send, not required.
        "HTTP-Referer": process.env.NEXT_PUBLIC_SITE_URL || "https://schedule-share.vercel.app",
        "X-Title": "Schedule Share",
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: PROMPT },
              { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } },
            ],
          },
        ],
        max_tokens: 8192,
        // No response_format: it maps to differently-strict JSON modes across
        // the providers OpenRouter can route to, some of which reject a
        // top-level array. The prompt already demands JSON-only, and the
        // fallback regex below catches everything short of that.
      }),
    });
  } catch (e) {
    return NextResponse.json({ error: "Couldn't reach OpenRouter." }, { status: 502 });
  }

  if (!orRes.ok) {
    const errText = await orRes.text().catch(() => "");
    return NextResponse.json(
      { error: "OpenRouter request failed (" + orRes.status + "): " + errText.slice(0, 300) },
      { status: 502 }
    );
  }

  let data;
  try {
    data = await orRes.json();
  } catch (e) {
    return NextResponse.json({ error: "OpenRouter sent back something unreadable. Please try again." }, { status: 502 });
  }
  const text = data?.choices?.[0]?.message?.content || "";
  const finishReason = data?.choices?.[0]?.finish_reason;

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const match = text.match(/\[[\s\S]*\]/);
    if (match) {
      try {
        parsed = JSON.parse(match[0]);
      } catch (e2) {
        /* fall through */
      }
    }
  }
  if (!Array.isArray(parsed)) {
    // OpenAI-style finish reasons, which is what every provider behind
    // OpenRouter's chat completions endpoint reports, Gemini included now
    // that it's reached through here rather than called directly.
    const hint = finishReason === "length"
      ? "That schedule had too many classes to read in one pass. Try cropping the screenshot to fewer days at a time."
      : "Couldn't read a schedule from that image. Try a clearer or less cluttered screenshot.";
    return NextResponse.json({ error: hint }, { status: 422 });
  }

  const events = parsed
    .map((e) => {
      const day = DAY_CODE[String(e.day || "").toUpperCase()];
      if (day === undefined || day === 0 || day === 6) return null; // no classes on Saturday/Sunday
      const start = /^\d{2}:\d{2}$/.test(e.start) ? e.start : "09:00";
      const end = /^\d{2}:\d{2}$/.test(e.end) ? e.end : start;
      return {
        day,
        start,
        end,
        title: String(e.title || "Class").slice(0, 80),
        location: shortenLocation(e.location).slice(0, 80),
      };
    })
    .filter(Boolean);

  if (!events.length) {
    return NextResponse.json({ error: "Couldn't find any classes in that image." }, { status: 422 });
  }

  return NextResponse.json({ events });
}
