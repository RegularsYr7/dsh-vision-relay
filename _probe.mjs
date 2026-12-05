
import { apply } from '@rainybox/dsh-vision-relay'

function makeWorld(opts) {
  const world = { registered: [], sections: [], hooks: [], effects: [], cleanups: [], calls: 0 }
  const llm = {
    listProviders: () => ['fake'],
    listModels: async (p) => p === 'fake' ? [
      { provider: 'fake', id: 'main', inputModalities: ['text'] },
      ...(opts.vision ? [{ provider: 'fake', id: 'vision-flash', inputModalities: ['text', 'image'] }] : []),
    ] : [],
    resolveModelInfo: async (provider, model) => ({ provider, model, inputModalities: model === 'main' ? ['text'] : ['text', 'image'] }),
    prepareCall: async () => ({ config: undefined, stream: async function* () {
      world.calls += 1
      yield { type: 'text-delta', text: 'TRANSCRIPT ' + world.calls }
    } }),
    on: () => {},
  }
  const ctx = {
    get(n) {
      if (n === 'llm') return llm
      if (n === 'systemPrompt') return { section: (s) => { world.sections.push(s); return () => {} } }
      return undefined
    },
    inject(names, cb) { cb(ctx) },
    effect(fn, label) { world.effects.push(label); const d = fn(); world.cleanups.push(d); return d },
    on(event, handler, o) { world.hooks.push({ event, handler, o }) },
    tools: { register(t) { world.registered.push(t) } },
  }
  return { world, llm, ctx }
}

const ref = (c) => ({ attachmentId: 'sha256:' + String(c).repeat(64).slice(0, 64), width: 10, height: 10, mediaType: 'image/png' })
const msg = (r) => ({ role: 'user', content: [{ type: 'image', attachment: r }], source: { kind: 'user' } })

// A: with a vision model — relay, dedupe, tool execution
{
  const { world, llm, ctx } = makeWorld({ vision: true })
  apply(ctx, {})
  const hook = world.hooks.find(h => h.event === 'agent/pre-step').handler
  const agent = { id: 'a1' }
  const d1 = await hook({ agent, signal: undefined, modelSelection: { provider: 'fake', model: 'main' } }, async () => ({ kind: 'enter', messages: [msg(ref('a'))] }))
  const d2 = await hook({ agent, signal: undefined, modelSelection: { provider: 'fake', model: 'main' } }, async () => ({ kind: 'enter', messages: [msg(ref('a'))] }))
  const tool = world.registered[0]
  const res = await tool.execute({ attachment_id: 'aaaaaaaa' }, {})
  const bad = await tool.execute({ path: '/tmp/nope.txt' }, {}).then(() => 'no-throw').catch(e => 'threw: ' + String(e.message).slice(0, 80))
  console.log(JSON.stringify({
    case: 'A vision present',
    appended1: d1.messages.length - 1,
    appended2: d2.messages.length - 1,
    calls: world.calls,
    toolOk: res.ok,
    toolModel: res.provider + '/' + res.model,
    toolText: String(res.description).slice(0, 40),
    badPath: bad,
    bridgeBefore: (await llm.resolveModelInfo('fake', 'main')).inputModalities,
  }))
  world.cleanups.forEach(c => typeof c === 'function' && c())
  const after = await makeWorld({vision:true})
  console.log(JSON.stringify({ case: 'A cleanup', restoredMethodIsOriginal: llm.resolveModelInfo.name || 'anonymous', bridgeAfterCleanup: (await llm.resolveModelInfo('fake','main')).inputModalities }))
}

// B: no vision model in catalog — nothing installs, nothing changes
{
  const { world, llm, ctx } = makeWorld({ vision: false })
  apply(ctx, {})
  const hook = world.hooks.find(h => h.event === 'agent/pre-step').handler
  const d = await hook({ agent: { id: 'b1' }, signal: undefined, modelSelection: { provider: 'fake', model: 'main' } }, async () => ({ kind: 'enter', messages: [msg(ref('b'))] }))
  console.log(JSON.stringify({
    case: 'B no vision model',
    appended: d.messages.length - 1,
    calls: world.calls,
    bridge: (await llm.resolveModelInfo('fake', 'main')).inputModalities,
    sectionText: (() => { const s = world.sections[0]; try { return JSON.stringify(s.text({ agent: { model: { current: () => ({ provider: 'fake', model: 'main' }) } } })).slice(0, 10) } catch (e) { return 'n/a' } })(),
  }))
}

// C: main route already sees images — relay stays out of the way
{
  const { world, ctx } = makeWorld({ vision: true })
  apply(ctx, {})
  const hook = world.hooks.find(h => h.event === 'agent/pre-step').handler
  const d = await hook({ agent: { id: 'c1' }, signal: undefined, modelSelection: { provider: 'fake', model: 'vision-flash' } }, async () => ({ kind: 'enter', messages: [msg(ref('c'))] }))
  console.log(JSON.stringify({ case: 'C main sees images', appended: d.messages.length - 1, calls: world.calls }))
}

// D: bridgeAdmission false — declaration untouched
{
  const { world, llm, ctx } = makeWorld({ vision: true })
  apply(ctx, { bridgeAdmission: false })
  console.log(JSON.stringify({ case: 'D bridge off', bridge: (await llm.resolveModelInfo('fake', 'main')).inputModalities }))
}
