import { useState } from 'react'
import { api } from './api'

type Account = { id: string; ownerRef: string }
type Payment = {
  id: string; status: string; amount: number; refundedAmount: number
  events?: { toStatus: string; createdAt: string }[]
}
const post = (path: string, body: object = {}) =>
  api(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  })

export default function Payments({ list, onDone }: { list: Account[]; onDone: () => void }) {
  const [payer, setPayer] = useState('')
  const [shop, setShop] = useState('')
  const [amount, setAmount] = useState('')
  const [p, setP] = useState<Payment | null>(null)
  const [error, setError] = useState('')

  async function run(action: () => Promise<void>) {
    setError('')
    try { await action() }
    catch (e) { setError((e as Error).message) }
    onDone()
  }

  const createShop = () => run(async () => {
    const name = prompt('Shop name')
    if (!name) return
    const { merchantId } = await post('/merchants', { name })
    const a = await post('/accounts', { ownerRef: name, merchantId })
    const saved = JSON.parse(localStorage.getItem('accounts') ?? '[]')
    localStorage.setItem('accounts', JSON.stringify([...saved, a.id]))
    setShop(a.id)
  })

  const create = () => run(async () => {
    const created = await post('/payments', {
      payerAccountId: payer,
      merchantAccountId: shop,
      amount: Math.round(Number(amount) * 100),
    })
    setP(await api(`/payments/${created.id}`))
  })

  const act = (name: string, body?: object) => run(async () => {
    try { await post(`/payments/${p!.id}/${name}`, body) }
    finally { setP(await api(`/payments/${p!.id}`)) }
  })

  const refund = () => {
    const rupees = Number(prompt('Refund amount in ₹'))
    if (rupees) act('refund', { amount: Math.round(rupees * 100) })
  }

  const options = list.map(a => <option key={a.id} value={a.id}>{a.ownerRef}</option>)

  return (
    <section>
      <h2>Payments</h2>
      {!sessionStorage.getItem('demo') &&
        <button onClick={createShop}>Create shop</button>}
      <select value={payer} onChange={e => setPayer(e.target.value)}>
        <option value="">Payer</option>{options}
      </select>
      <select value={shop} onChange={e => setShop(e.target.value)}>
        <option value="">Shop</option>{options}
      </select>
      <input type="number" placeholder="₹" value={amount} onChange={e => setAmount(e.target.value)} />
      <button onClick={create} disabled={!payer || !shop || Number(amount) <= 0}>Create payment</button>
      {error && <p>{error}</p>}
      {p && (
        <div>
          <p>₹{p.amount / 100} · <b>{p.status}</b> · refunded ₹{p.refundedAmount / 100}</p>
          {p.status === 'created' && <button onClick={() => act('authorize')}>Authorize</button>}
          {p.status === 'authorized' && <>
            <button onClick={() => act('capture')}>Capture</button>
            <button onClick={() => act('void')}>Void</button>
          </>}
          {['captured', 'partially_refunded'].includes(p.status) &&
            <button onClick={refund}>Refund</button>}
            <ul>
            {p.events?.map((e, i) => (
              <li key={i}>
                {new Date(e.createdAt).toLocaleTimeString()} · {e.toStatus}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}