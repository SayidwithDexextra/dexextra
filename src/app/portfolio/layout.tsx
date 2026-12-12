import { ReactNode } from 'react'

// /portfolio is retired and redirects to the home page (see page.tsx).
export default function PortfolioLayout({ children }: { children: ReactNode }) {
  return <>{children}</>
}
