import { useEffect, useState } from 'react'
import { api } from './api'

type Account = { id: string; ownerRef: string }
type Funding = { id: string; status: string }

export default function Bank({ list, onDone }: { list: Account[]; onDone: () => void }) {
  const admin = !sessionStorage.getItem('demo')
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [funding, setFunding] = useState<Funding | null>(null)
  const [breaker, setBreaker] = useState('')
  const [error, setError] = useState('')

  const control = async (path = '', body?: object) => {
    const s = await api('/provider' + path,
      body ? { method: 'POST', body: JSON.stringify(body) } : {})
    setBreaker(s.breaker.state)
  }

  useEffect(() => { if (admin) control().catch(() => {}) }, [])

  async function run(action: () => Promise<void>) {
    setError('')
    try { await action() }
    catch (e) { setError((e as Error).message) }
    if (admin) await control().catch(() => {})
    onDone()
  }

  const fund = () => run(async () => {
    setFunding(null)
    setFunding(await api('/fundings', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ accountId: to, amount: Math.round(Number(amount) * 100) }),
    }))
  })

  const check = () => run(async () => setFunding(await api(`/fundings/${funding!.id}`)))

  const chaos = (body: object) => run(async () => {
    await control('/reset', {})
    await control('/chaos', body)
  })

  return (
    <section>
      <h2>Bank funding</h2>
      <select value={to} onChange={e => setTo(e.target.value)}>
        <option value="">Account</option>
        {list.map(a => <option key={a.id} value={a.id}>{a.ownerRef}</option>)}
      </select>
      <input type="number" placeholder="₹" value={amount} onChange={e => setAmount(e.target.value)} />
      <button onClick={fund} disabled={!to || Number(amount) <= 0}>Fund</button>
      {funding && <p>Funding: <b>{funding.status}</b> <button onClick={check}>Refresh</button></p>}
      {error && <p>{error}</p>}
      {admin && (
        <div>
          <p>Circuit breaker: <b>{breaker || 'unavailable'}</b></p>
          <button onClick={() => chaos({})}>Healthy</button>
          <button onClick={() => chaos({ down: true })}>Bank down</button>
          <button onClick={() => chaos({ errorRate: 0.5 })}>Flaky</button>
          <button onClick={() => chaos({ declineRate: 1 })}>Decline all</button>
        </div>
      )}
    </section>
  )
}