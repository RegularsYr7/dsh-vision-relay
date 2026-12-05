
import { apply } from '@rainybox/dsh-vision-relay'
function world(vision) {
  const w = { registered: [], hooks: [], calls: 0, listCalls: 0 }
  const llm = {
    listProviders: () => ['fake'],
    listModels: async () => { w.listCalls += 1; return [
      { provider: 'fake', id: 'main', inputModalities: ['text'] },
      ...(vision ? [{ provider: 'fake', id: 'vision-flash', inputModalities: ['text', 'image'] }] : []),
    ] },
    resolveModelInfo: async (p, m) => ({ provider: p, model: m, inputModalities: m === 'main' ? ['text'] : ['text', 'image'] }),
    prepareCall: async () => ({ config: undefined, stream: async function* () { w.calls += 1; yield { type: 'text-delta', text: 'T' } } }),
    on: () => {},
  }
  const ctx = {
    get(n) { if (n === 'llm') return llm; if (n === 'systemPrompt') return { section: () => () => {} }; },
    inject(n, cb) { cb(ctx) }, effect(fn) { return fn() },
    on(e, h, o) { w.hooks.push({ e, h, o }) }, tools: { register(t) { w.registered.push(t) } },
  }
  return { w, llm, ctx }
}
const ref = (c) => ({ attachmentId: 'sha256:' + c.repeat(64), width: 8, height: 8, mediaType: 'image/png' })
const call = async (w, r) => {
  const h = w.hooks.find(x => x.e === 'agent/pre-step').h
  const d = await h({ agent: { id: 'z' }, signal: undefined, modelSelection: { provider: 'fake', model: 'main' } }, async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'image', attachment: r }] }] }))
  return d.messages.length - 1
}
const A = world(true); apply(A.ctx, {})
const a = await call(A.w, ref('a'))
const B = world(false); apply(B.ctx, {})
const b = await call(B.w, ref('b'))
console.log(JSON.stringify({ a, b, aListCalls: A.w.listCalls, bListCalls: B.w.listCalls, bCalls: B.w.calls }))
