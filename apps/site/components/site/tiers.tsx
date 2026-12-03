import { Section } from "@/components/site/bits"
import { Badge } from "@/components/ui/badge"
import { TIERS } from "@/lib/content"

export function Tiers() {
  return (
    <Section id="tiers" eyebrow="Free and paid" title="Free stays free. The paid line follows the buyer.">
      <div className="mb-4 flex items-center gap-2">
        <Badge variant="secondary">Planned</Badge>
        <span className="text-sm text-muted-foreground">
          Only the free column exists today. The Team and Enterprise columns describe plans; there is no pricing and nothing to buy.
        </span>
      </div>
      <p className="mb-6 max-w-3xl text-muted-foreground">
        Anything that touches a business system or involves a second person is paid. A feature that is
        free is never moved into a paid tier.
      </p>
      <div className="overflow-x-auto rounded-lg border" tabIndex={0} role="region" aria-label="Free versus planned paid tiers" >
        <table className="w-full min-w-[40rem] text-left text-sm">
          <thead className="bg-muted">
            <tr>
              <th scope="col" className="p-3 font-medium"><span className="sr-only">Feature</span></th>
              <th scope="col" className="p-3 font-medium">Free (open source, local)</th>
              <th scope="col" className="p-3 font-medium">Team (hosted, planned)</th>
              <th scope="col" className="p-3 font-medium">Enterprise (planned)</th>
            </tr>
          </thead>
          <tbody>
            {TIERS.map((r) => (
              <tr key={r.row} className="border-t align-top">
                <th scope="row" className="p-3 font-medium">{r.row}</th>
                <td className="p-3">{r.free}</td>
                <td className="p-3 text-muted-foreground">{r.team}</td>
                <td className="p-3 text-muted-foreground">{r.enterprise}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  )
}
