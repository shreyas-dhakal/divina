import type { MetadataRoute } from "next"

import { SITE_URL } from "@/lib/site"

export default function sitemap(): MetadataRoute.Sitemap {
  return [`${SITE_URL}/`, `${SITE_URL}/docs`].map((url) => ({ url }))
}
