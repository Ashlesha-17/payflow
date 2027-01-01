import { useState } from 'react'
import { api } from './api'

type Account = { id: string; ownerRef: string }
type Item = { entryId: string; type: string; amount: number; createdAt: string }

export default function Transfers({ list, onDone }: { list: Account[]; onDone: () => void }) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [error, setError] = useState('')

  const history = async (id: string) =>
    setItems(id ? (await api(`/accounts/${id}/transactions`)).items : [])

  async function run(action: () => Promise<void>) {
    setError('')
    try { await action() }
    catch (e) { setError((e as Error).message) }
  }

  const send = () => run(async () => {
    await api('/transfers', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ fromId: from, toId: to, amount: Math.round(Number(amount) * 100) }),
    })
    setAmount('')
    onDone()
    await history(from)
  })

  const options = list.map(a => <option key={a.id} value={a.id}>{a.ownerRef}</option>)

  return (
    <section>
      <h2>Transfer</h2>
      <select value={from} onChange={e => { setFrom(e.target.value); run(() => history(e.target.value)) }}>
        <option value="">From</option>{options}
      </select>
      <select value={to} onChange={e => setTo(e.target.value)}>
        <option value="">To</option>{options}
      </select>
      <input type="number" placeholder="₹" value={amount} onChange={e => setAmount(e.target.value)} />
      <button onClick={send} disabled={!from || !to || from === to || Number(amount) <= 0}>Send</button>
      {error && <p>{error}</p>}
      <ul>
        {items.map(i => (
          <li key={i.entryId}>
            {new Date(i.createdAt).toLocaleString()} · {i.type} · ₹{(i.amount / 100).toFixed(2)}
          </li>
        ))}
      </ul>
    </section>
  )
}