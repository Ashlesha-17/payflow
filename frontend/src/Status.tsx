import { useEffect, useState } from 'react'
import { api } from './api'

type Run = { finishedAt: string; ok: boolean }
type Report = { ok: boolean; checks: { name: string; status: string; problems: number }[] }

export default function Status() {
  const [last, setLast] = useState<Run | null>(null)
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')

  async function load(runNow = false) {
    setError('')
    try {
      if (runNow) await api('/reconciliation/run', { method: 'POST' })
      setLast((await api('/reconciliation/status')).lastRun)
      setReport(await api('/reconciliation/integrity'))
    } catch (e) { setError((e as Error).message) }
  }

  useEffect(() => { load() }, [])

  return (
    <section>
      <h2>System status</h2>
      <button onClick={() => load(true)}>Run reconciliation</button>
      <p>
        Last run: {last
          ? `${new Date(last.finishedAt).toLocaleTimeString()} · ${last.ok ? 'OK' : 'Failed'}`
          : 'not run yet'}
      </p>
      {report && <p>Ledger: <b>{report.ok ? 'healthy' : 'problems found'}</b></p>}
      <ul>
        {report?.checks.map(c => (
          <li key={c.name}>{c.status} · {c.name.replaceAll('_', ' ')} ({c.problems})</li>
        ))}
      </ul>
      {error && <p>{error}</p>}
    </section>
  )
}