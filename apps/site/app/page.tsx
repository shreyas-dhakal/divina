import { Hero } from "@/components/site/hero"
import { Problem } from "@/components/site/problem"
import { HowItWorks } from "@/components/site/how-it-works"
import { Finding } from "@/components/site/finding"
import { Format } from "@/components/site/format"
import { Terminal } from "@/components/site/terminal"
import { QuickStart } from "@/components/site/quickstart"
import { Status } from "@/components/site/status"
import { Tiers } from "@/components/site/tiers"
import { Faq } from "@/components/site/faq"
import { Pilot } from "@/components/site/pilot"

export default function Home() {
  return (
    <>
      <Hero />
      <Problem />
      <HowItWorks />
      <Finding />
      <Format />
      <Terminal />
      <QuickStart />
      <Status />
      <Tiers />
      <Faq />
      <Pilot />
    </>
  )
}
