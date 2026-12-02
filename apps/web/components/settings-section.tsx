import type { ReactNode } from 'react'

// The card, row and inline-code shapes of the Settings screen. A module of its
// own, with no 'use client', so the server page and the client sections
// (camera list, recording state) draw the same rows.

export function Section({
  title,
  blurb,
  action,
  children,
}: {
  title: string
  blurb: ReactNode
  /** A control beside the title, e.g. "Add camera". */
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="bg-card overflow-hidden rounded-xl border">
      <div className="border-b px-4 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          {action}
        </div>
        <p className="text-muted-foreground mt-1.5 text-[12.5px] leading-relaxed">{blurb}</p>
      </div>
      {children}
    </section>
  )
}

export function Row({
  label,
  detail,
  value,
  badge,
}: {
  label: string
  detail: string
  value: ReactNode
  badge?: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{label}</div>
        <div className="text-muted-foreground mt-0.5 text-[11.5px] leading-relaxed">{detail}</div>
      </div>
      <div className="text-[13px] tabular-nums">{value}</div>
      {badge ? (
        <span className="text-muted-foreground rounded-full border px-2 py-0.5 text-[11px]">
          {badge}
        </span>
      ) : null}
    </div>
  )
}

export function Mono({ children }: { children: ReactNode }) {
  return <span className="text-secondary-foreground font-mono text-xs">{children}</span>
}
