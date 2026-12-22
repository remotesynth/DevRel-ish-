import { ImageResponse } from "@vercel/og";

export function renderEventPreview({ title, when, place, attribution }: {
  title: string;
  when: string;
  place: string;
  attribution: string;
}) {
  const fontSize = title.length > 95 ? 54 : title.length > 55 ? 66 : 78;
  return new ImageResponse(
    <div style={{
      display: "flex", flexDirection: "column", justifyContent: "space-between",
      width: "100%", height: "100%", padding: "62px 72px",
      background: "#faeee1", color: "#29201c", borderTop: "14px solid #9c412b",
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 28 }}>
        <span style={{ fontWeight: 700, color: "#9c412b", fontSize: 34 }}>DevRel(ish)</span>
        <span style={{ color: "#6b5147" }}>{attribution.slice(0, 70)}</span>
      </div>
      <div style={{ fontSize, lineHeight: 1.1, fontWeight: 700, lineClamp: 3, overflow: "hidden", overflowWrap: "break-word" }}>
        {title.slice(0, 170)}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "2px solid #caa895", paddingTop: 20, fontSize: 30 }}>
        <span>{when}</span>
        {place && <span style={{ color: "#6b5147", fontSize: 26 }}>{place.slice(0, 100)}</span>}
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
      headers: { "Cache-Control": "public, max-age=60, must-revalidate" },
    },
  );
}
