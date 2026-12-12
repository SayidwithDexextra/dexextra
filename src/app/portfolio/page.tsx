import { redirect } from 'next/navigation'

// The standalone /portfolio page was retired on 2026-12-12 (Sayid: no longer used).
// Account details live in the header's portfolio panel. Old links land on the home page.
export default function PortfolioPage() {
  redirect('/')
}
