import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { calcAnnualLeave, isUnderOneYear } from '@/lib/annualLeave'

export const runtime = 'nodejs'
export const maxDuration = 60

const DEDUCTS = ['ANNUAL', 'HALF_DAY', 'AM_HALF', 'PM_HALF', 'GROUP'] as const

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  )

  // KST 기준 오늘 날짜
  const today = new Date(Date.now() + 9 * 3600000)
  const yearStart = `${today.getUTCFullYear()}-01-01`

  const oneYearAgo = new Date(today)
  oneYearAgo.setUTCFullYear(oneYearAgo.getUTCFullYear() - 1)

  // ── 1년 미만 직원: 월별 연차 적립 ──────────────────────────────────────────
  const { data: juniorEmployees, error } = await supabase
    .from('employees')
    .select('id, name, hired_at, annual_leave_days, remaining_leaves')
    .eq('is_active', true)
    .not('hired_at', 'is', null)
    .gt('hired_at', oneYearAgo.toISOString().slice(0, 10))

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const accrued: string[] = []
  const skipped: string[] = []

  for (const emp of juniorEmployees ?? []) {
    const hiredAt = new Date(emp.hired_at)

    if (!isUnderOneYear(hiredAt, today)) {
      skipped.push(emp.name)
      continue
    }

    const newEntitlement = calcAnnualLeave(hiredAt, today)
    const prevEntitlement = Math.round(Number(emp.annual_leave_days ?? 0) * 10) / 10
    const increment = Math.round((newEntitlement - prevEntitlement) * 10) / 10

    if (increment <= 0) {
      skipped.push(emp.name)
      continue
    }

    const newRemaining = Math.round((Number(emp.remaining_leaves) + increment) * 10) / 10

    const { error: updateError } = await supabase
      .from('employees')
      .update({
        annual_leave_days: newEntitlement,
        remaining_leaves: newRemaining,
      })
      .eq('id', emp.id)

    if (updateError) {
      console.error('[accrue-annual-leave] junior update failed:', emp.name, updateError.message)
    } else {
      accrued.push(`${emp.name}: +${increment}일 (${prevEntitlement} → ${newEntitlement}, 잔여 ${newRemaining})`)
    }
  }

  // ── 1년 이상 직원: remaining_leaves 동기화 ────────────────────────────────
  // 연초 리셋 포함 — 매일 실행되지만 idempotent (실제 사용량 기반 재계산)
  const { data: seniorEmployees, error: seniorError } = await supabase
    .from('employees')
    .select('id, name, hired_at, annual_leave_days, remaining_leaves')
    .eq('is_active', true)
    .not('hired_at', 'is', null)
    .lte('hired_at', oneYearAgo.toISOString().slice(0, 10))

  if (seniorError) {
    console.error('[accrue-annual-leave] senior fetch failed:', seniorError.message)
  }

  const synced: string[] = []

  for (const emp of seniorEmployees ?? []) {
    const hiredAt = new Date(emp.hired_at)
    const correctEntitlement = calcAnnualLeave(hiredAt, today)

    const { data: usedRows } = await supabase
      .from('leave_requests')
      .select('days_used')
      .eq('employee_id', emp.id)
      .in('status', ['APPROVED', 'PENDING'])
      .in('leave_type', [...DEDUCTS])
      .gte('start_date', yearStart)

    const usedThisYear = Math.round(
      (usedRows ?? []).reduce((s, r) => s + Number(r.days_used), 0) * 10,
    ) / 10
    const correctRemaining = Math.max(
      Math.round((correctEntitlement - usedThisYear) * 10) / 10,
      0,
    )

    const entitlementChanged = correctEntitlement !== Number(emp.annual_leave_days)
    const remainingDrifted = Math.abs(correctRemaining - Number(emp.remaining_leaves)) > 0.01

    if (!entitlementChanged && !remainingDrifted) continue

    const { error: updateError } = await supabase
      .from('employees')
      .update({
        annual_leave_days: correctEntitlement,
        remaining_leaves: correctRemaining,
      })
      .eq('id', emp.id)

    if (updateError) {
      console.error('[accrue-annual-leave] senior sync failed:', emp.name, updateError.message)
    } else {
      synced.push(`${emp.name}: 잔여 ${Number(emp.remaining_leaves)} → ${correctRemaining}일`)
    }
  }

  return NextResponse.json({ ok: true, accrued, skipped, synced })
}
