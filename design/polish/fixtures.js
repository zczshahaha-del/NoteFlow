import { useAppStore as store } from '../../src/store'

const time = '2026-12-08T06:26:00Z'
const title = 'Redis 缓存旁路模式'
const lead =
  '商品详情页的访问量很高，但价格和库存只在少数时候发生变化。每次打开页面，都需要重新查询数据库吗？'
const note = [
  lead,
  '## 读取数据',
  '在 **缓存旁路模式**（Cache Aside）下，应用先查询 Redis。只有缓存未命中时，才从数据库读取商品信息，并将结果写回缓存。',
  '```python\ndef get_product(product_id):\n    key = f"product:{product_id}"\n    product = cache.get(key)\n    if product is None:\n        product = db.find(product_id)\n        cache.set(key, product, ttl=300)\n    return product\n```',
  '> 这里的 `ttl=300` 表示五分钟后缓存自动过期。实际项目里，还要考虑商品允许展示旧数据的最长时间。',
  '## 更新价格',
  '用户把价格从 129 元调到 99 元。先更新数据库，事务提交后再删除对应的缓存。下一次读取时，应用会从数据库取回新价格。',
  '| 操作 | 数据库 | 缓存 |\n| :--- | :--- | :--- |\n| 调价前 | 129 元 | 129 元 |\n| 提交事务 | 99 元 | 129 元 |\n| 删除缓存 | 99 元 | 空 |\n| 再次读取 | 99 元 | 99 元 |',
  '### 删除失败了怎么办',
  '可以把删除任务交给队列重试。为缓存设置合理的过期时间，限制旧价格可能保留的时长。',
  '## 处理并发请求',
  '当多个请求同时读取一个刚刚失效的热门商品时，数据库会在短时间内承受大量重复查询。',
  '1. 只允许一个请求从数据库重建缓存。\n2. 其余请求短暂等待，再尝试读取。\n3. 记录等待时长和缓存命中率，检查优化效果。',
  '## 适用场景',
  '读请求明显多于写请求、允许短时间数据不一致的场景更适合这种模式。下单时仍应按交易系统的实时价格结算。',
].join('\n\n')
const revised = note
  .replace(
    lead,
    '用户反复浏览同一件商品时，价格通常没变。把商品详情暂存在 Redis 里，就能减少数据库的重复查询。',
  )
  .replace('## 读取数据', '## 先查缓存，再查数据库')
  .replace('## 更新价格', '## 调价后如何更新缓存')
const files = {}
const rows = []
function file(id, name, content, flags = {}) {
  files[id] = content
  rows.push({
    id,
    title: name,
    content,
    createdAt: time,
    updatedAt: time,
    categoryId: null,
    tags: [],
    contentHash: id,
  })
  return { type: 'file', id, name: name + '.md', createdAt: time, updatedAt: time, tags: [], ...flags }
}
function folder(id, name, ...children) {
  return { id, name, type: 'folder', children }
}
const treeData = [
  folder(
    'backend',
    '后端开发',
    file('cache', title, note),
    file(
      'index',
      'MySQL 索引设计',
      '## 联合索引\n\n订单列表经常按用户筛选，再按时间倒序排列。可以建立 `(user_id, created_at)` 索引，观察执行计划是否改变。\n\n## 覆盖索引\n\n查询需要的字段都能从索引中取到时，可以省去额外的回表。',
    ),
    file(
      'queue',
      '消息队列与重试',
      '## 消费失败\n\n先记录消息标识和重试次数，保证同一笔订单只处理一次。\n\n## 退避时间\n\n逐次增加重试间隔，给下游服务恢复的时间。',
    ),
    file(
      'race',
      '缓存击穿与雪崩',
      '## 热点数据失效\n\n缓存击穿发生在大量请求同时查询同一个失效的热点键时。\n\n## 分散过期时间\n\n为缓存过期时间加上一段随机偏移，减少集中失效。',
    ),
  ),
  folder(
    'web',
    '前端开发',
    file(
      'http',
      'HTTP 缓存策略',
      '## 强缓存\n\n响应头里的 `Cache-Control` 可以控制浏览器复用缓存的时间。\n\n## 协商缓存\n\n缓存过期后，浏览器可以携带 ETag 发起条件请求。',
      { favorite: true },
    ),
    file(
      'hooks',
      'React 渲染笔记',
      '## 为什么会重新渲染\n\n组件的状态改变后，React 会重新调用组件来计算界面。',
    ),
    file(
      'css',
      'CSS 网格布局',
      '## 两栏布局\n\n左侧固定，右侧占据剩余空间。\n\n```css\nmain { grid-template-columns: 260px minmax(0, 1fr); }\n```',
    ),
  ),
  folder(
    'design',
    '产品设计',
    file('type', '中文排版备忘', '## 阅读距离\n\n每次调整字号后，同步看一段较长的正文和一组带标点的列表。'),
  ),
  folder(
    'book',
    '读书笔记',
    file('reading', '设计中的设计', '## 留白\n\n给读者一点想象的空间。', { favorite: true }),
  ),
  folder('ideas', '灵感随记', file('plan', '周末计划', '- 逛一家街角的旧书店\n- 在河边走一走')),
]
function cite(row, i = 0) {
  return {
    noteId: row.id,
    noteTitle: row.title,
    sourceType: 'note',
    snippet: row.content.replace(/[#*`]/g, '').slice(0, 95),
    sectionTitle: row.content.match(/## (.+)/)?.[1],
    sectionId: null,
    chunkId: null,
    score: 1 - i / 10,
  }
}
const sessions = ['写入后为什么要删缓存？', '比较两种 HTTP 缓存', '整理索引设计思路', 'React 的渲染时机'].map(
  (title, i) => ({
    id: 'session-' + i,
    title,
    status: 'active',
    currentNoteId: 'cache',
    createdAt: time,
    updatedAt: time,
    lastMessageAt: time,
  }),
)
const reply =
  '假设两次调价几乎同时发生，第一次把价格改为 109 元，第二次改为 99 元。\n\n**直接更新缓存**\n\n如果第一次写缓存的动作更慢，它就可能用 109 元覆盖刚写入的 99 元。\n\n**删除缓存**\n\n两次删除的顺序即使颠倒，下一次读取仍会去数据库取最新价格。\n\n需要注意，删除也可能失败，所以还要配合重试和过期时间。【1】'
const chats = sessions.map((s, i) => [
  {
    id: s.id + 'q',
    role: 'user',
    text: i ? s.title : '更新数据库之后，为什么通常会删除缓存，而不直接更新它？',
  },
  {
    id: s.id + 'a',
    role: 'assistant',
    text: i ? files[['cache', 'http', 'index', 'hooks'][i]] : reply,
    sources: [cite(rows[[0, 4, 1, 5][i]])],
  },
])
const preview = {
  id: 'edit',
  noteId: 'cache',
  targetType: 'note',
  sectionId: null,
  oldContent: note,
  newContent: revised,
  instruction: '给这篇笔记加一个更具体的开头，整理小标题。',
  changeSummary: ['用商品调价解释读写顺序', '让小标题直接说明操作'],
  status: 'preview',
  createdAt: time,
  updatedAt: time,
  currentRevisionId: 'v2',
}
const topic = 'HTTP 缓存与资源更新'
const sections = [
  [
    '为什么要缓存静态资源',
    '一张首页封面图有 2 MB。假如每次回到首页都重新下载，用户就得反复等待同一张图片。浏览器缓存能让下一次访问快很多。\n\n### 第一次访问\n\n服务器把封面图和缓存策略一起发送给浏览器。\n\n```http\nCache-Control: public, max-age=3600\n```\n\n### 再次访问\n\n一小时以内再次打开首页，浏览器通常可以直接使用本地副本。',
  ],
  [
    '强缓存与协商缓存',
    '资源过期后，浏览器可以发送条件请求。如果文件没变，服务器返回 `304`，无需再传完整内容。',
  ],
  ['文件更新与版本号', '把内容摘要放进文件名。每次图片改变时，页面引用的地址也会改变。'],
  ['在浏览器里验证', '打开网络面板，观察状态码与传输大小。'],
].map(([title, text], i) => ({
  id: 's' + i,
  title,
  level: 2,
  sortOrder: i,
  outlineText: '## ' + title,
  content: '## ' + title + '\n\n' + text,
  status: 'generated',
}))

const memories = [
  '在学习 Web 性能优化，最近重点关注浏览器缓存和接口响应时间。',
  '写技术笔记时喜欢先举例，再解释原理。',
  '示例代码优先使用 Python，每段只说明一个问题。',
  '下个月想整理一份后端开发面试笔记。',
].map((content, i) => ({
  id: 'm' + i,
  content,
  memoryType: ['interest', 'writing_style', 'preference', 'goal'][i],
  status: 'active',
  value: content,
  scope: 'global',
  tags: [],
  source: 'manual',
  createdAt: time,
  updatedAt: time,
}))
const trash = ['旧版接口约定', '周会记录 · 十一月'].map((name, i) => ({
  ...rows[i],
  title: name,
  id: 'trash-' + i,
  deletedAt: time,
}))

export function init(scene) {
  const auth = ['login', 'register', 'password', 'code', 'reset'].includes(scene)
  const empty = scene === 'empty'
  const fresh = scene === 'newChat'
  const draftMode = ['draft', 'plan', 'brief', 'save'].includes(scene)
  const editMode = ['edit', 'diff', 'changes', 'revisions'].includes(scene)
  const draft = {
    id: 'draft',
    topic,
    title: topic,
    categoryId: null,
    bodyInstruction: '',
    draftConfig: {
      generationBrief: { title: topic, requirements: '用一张首页封面图说明缓存的作用', rawRequest: topic },
    },
    outline: sections.map((s) => s.outlineText).join('\n'),
    assembledContent: scene === 'save' ? sections.map((s) => s.content).join('\n\n') : '',
    status: scene === 'save' ? 'assembled' : 'outline_ready',
    sections,
  }
  // Fixtures only exist inside this page. All unknown paths fail locally.
  window.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://preview.invalid')
    const path = url.pathname.replace(/^\/api/, '')
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
    if (path === '/auth/me' && auth) return json({ detail: '尚未登录' }, 401)
    if (path.startsWith('/auth/'))
      return json({
        user: { id: 'demo', email: 'lin@example.invalid', displayName: '林川', emailVerified: true },
        message: '示例验证码为 123456',
        developmentCode: '123456',
      })
    if (path === '/note-selection-rewrite') return json({ newContent: revised.split('\n\n')[0] })
    if (path === '/settings') return json({ settings: { memoryEnabled: true, preferences: {} } })
    if (path === '/memories') return json({ memories })
    if (path.endsWith('/outline')) return json({ sections: [] })
    if (path === '/notes/search') {
      const { query, scope } = JSON.parse(options.body)
      const matches = rows.filter((row) =>
        (scope === 'title' ? row.title : scope === 'content' ? row.content : row.title + row.content)
          .toLowerCase()
          .includes(query.toLowerCase()),
      )
      return json({
        query: { searchQuery: query, originalQuery: query, terms: [query] },
        results: matches.map(cite),
      })
    }
    if (path === '/notes')
      return json({ notes: url.searchParams.get('scope') === 'trash' ? trash : rows, nextCursor: null })
    if (path.startsWith('/notes/')) return json({ note: rows.find((row) => row.id === path.split('/')[2]) })
    if (path.startsWith('/note-drafts/')) return json({ draft })
    if (path.endsWith('/revisions'))
      return json({
        revisions: ['v1', 'v2'].map((id, i) => ({
          ...preview,
          id,
          editId: preview.id,
          source: i ? 'revision' : 'generated',
          previousRevisionId: i ? 'v1' : null,
          newContent: i ? revised : note,
        })),
      })
    if (path.startsWith('/note-edit-previews/')) return json({ preview })
    return json({ detail: '离线预览未连接这项服务' }, 503)
  }
  const selectChat = (id) =>
    store.setState({ agentSessionId: id, chatMessages: chats[sessions.findIndex((s) => s.id === id)] ?? [] })
  store.setState({
    serverSyncReady: false,
    hydratedUserId: null,
    treeData: empty ? [] : treeData,
    fileContents: empty ? {} : files,
    selectedFileId: empty ? null : 'cache',
    expandedFolderIds: new Set(['backend', 'web']),
    centerMode: draftMode ? 'draft' : editMode ? 'edit' : 'note',
    draftSeed: draftMode ? topic : '',
    pendingCheckpoint: draftMode
      ? { id: 'cp', checkpointType: 'draft_workspace', payload: { draftId: 'draft' } }
      : null,
    activeEditPreview: editMode ? preview : null,
    editPreviewDrafts: {},
    deletedNotes: trash,
    agentSessionId: fresh ? null : sessions[0].id,
    chatSessions: sessions,
    chatMessages: fresh ? [] : chats[0],
    refreshChatSessions: async () => {},
    switchChatSession: async (id) => selectChat(id),
    newChatSession: async () => selectChat(null),
    updateFileContent: (id, text) =>
      store.setState((state) => ({ fileContents: { ...state.fileContents, [id]: text } })),
    sendMessage: (text) =>
      store.setState((state) => ({
        chatMessages: [
          ...state.chatMessages,
          { id: crypto.randomUUID(), role: 'user', text },
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            text: '（示例回复）' + reply,
            sources: [cite(rows[0])],
          },
        ],
      })),
  })
  return auth
}
