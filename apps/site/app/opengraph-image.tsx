import { ImageResponse } from "next/og"

export const alt = "Divina: code review checks the code, we check the customer"
export const size = { width: 1200, height: 630 }
export const contentType = "image/png"

export default function Image() {
  return new ImageResponse(
    (
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", width: "100%", height: "100%", padding: 80, background: "#0a0a0a", color: "#fafafa" }}>
        <div style={{ fontSize: 40, opacity: 0.7 }}>Divina</div>
        <div style={{ fontSize: 76, fontWeight: 700, lineHeight: 1.1, marginTop: 24 }}>
          Code review checks the code. We check the customer.
        </div>
      </div>
    ),
    size
  )
}
