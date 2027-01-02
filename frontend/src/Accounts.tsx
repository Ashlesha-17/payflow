import { useEffect, useState } from 'react'
import { api } from './api'
import Transfers from './Transfers'
import Payments from './Payments'
import Bank from './Bank'

type Account = { id: string; ownerRef: string; balance: number }

// the API has no "list accounts" route, so remember IDs in the browser
const ids = (): string[] => JSON.parse(localStorage.getItem('accounts') ?? '[]')
const post = (path: string, body: object, headers?: HeadersInit) =>
  api(path, { method: 'POST', body: JSON.stringify(body), headers })

export default function Accounts() {
  const [list, setList] = useState<Account[]>([])
  const [name, setName] = useState('')
  const [error, setError] = useState('')

  const load = async () => {
    const saved = ids()
    const results = await Promise.allSettled(saved.map(id => api(`/accounts/${id}`)))

    // forget accounts that no longer exist (for example after a database reset)
    const alive = saved.filter((_, i) => {
      const r = results[i]
      return r.status === 'fulfilled' || (r.reason as { status?: number }).status !== 404
    })
    if (alive.length !== saved.length) localStorage.setItem('accounts', JSON.stringify(alive))

    const failure = results.find(
      r => r.status === 'rejected' && (r.reason as { status?: number }).status !== 404,
    )
    if (failure) setError((failure as PromiseRejectedResult).reason.message)

    setList(results.flatMap(r => (r.status === 'fulfilled' ? [r.value as Account] : [])))
  }

  useEffect(() => { load() }, [])

  async function run(action: () => Promise<void>) {
    setError('')
    try { await action(); await load() }
    catch (e) { setError((e as Error).message) }
  }

  const create = () => run(async () => {
    const a = await post('/accounts', { ownerRef: name })
    localStorage.setItem('accounts', JSON.stringify([...ids(), a.id]))
    setName('')
  })

  const topUp = (id: string) => run(async () => {
    const rupees = Number(prompt('Amount in ₹'))
    if (!rupees) return
    let bank = localStorage.getItem('bank')
    if (!bank) {
      bank = (await post('/accounts', { ownerRef: 'bank', type: 'system' })).id as string
      localStorage.setItem('bank', bank)
    }
    await post(`/accounts/${id}/topup`,
      { bankAccountId: bank, amount: Math.round(rupees * 100) },
      { 'Idempotency-Key': crypto.randomUUID() })
  })

  return (
    <section>
      <h2>Accounts</h2>
      <input placeholder="Owner name" value={name} onChange={e => setName(e.target.value)} />
      <button onClick={create} disabled={!name.trim()}>Create</button>
      {error && <p>{error}</p>}
      <ul>
        {list.map(a => (
          <li key={a.id}>
            {a.ownerRef}: ₹{(a.balance / 100).toFixed(2)} <code>{a.id}</code>
            {!sessionStorage.getItem('demo') &&
              <button onClick={() => topUp(a.id)}>Top up</button>}
          </li>
        ))}
      </ul>
      <Transfers list={list} onDone={load} />
      <Payments list={list} onDone={load} />
      <Bank list={list} onDone={load} />
    </section>
  )
}