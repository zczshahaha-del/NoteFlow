export const groups = [
  [
    '官网与账号',
    'login',
    {
      site: '产品官网',
      login: '邮箱登录',
      verify: '输入验证码',
      password: '密码登录',
      register: '创建账号',
      reset: '找回密码',
      newPassword: '重设密码',
    },
  ],
  [
    '知识库',
    'search',
    {
      empty: '空知识库',
      library: '知识库目录',
      search: '全局搜索',
      none: '无匹配结果',
      create: '新建与模板',
      folder: '新建文件夹',
      move: '移动笔记',
      remove: '删除确认',
    },
  ],
  [
    '阅读与编辑',
    'code',
    {
      desk: '三栏工作台',
      read: '阅读与编辑',
      focus: '专注阅读',
      code: '技术笔记',
      outline: '本文目录',
      tags: '标签管理',
      files: '附件',
      links: '双向链接',
      versions: '版本历史',
      conflict: '保存冲突',
    },
  ],
  [
    '知流 AI',
    'desk',
    {
      welcome: '新对话',
      chat: '对话与引用',
      history: '对话历史',
      trace: '任务进度',
      retry: '回复中断',
      brief: '写作提案',
    },
  ],
  [
    '草稿与审阅',
    'draft',
    {
      draft: '章节草稿',
      organize: '管理大纲',
      save: '保存草稿',
      quick: '选区修改',
      compare: '原文对照',
      revision: '修改稿',
      diff: '逐行差异',
    },
  ],
  [
    '账号与偏好',
    'memory',
    {
      account: '账号菜单',
      profile: '账号与安全',
      email: '更换邮箱',
      appearance: '外观',
      mind: 'AI 与记忆',
      memory: '记忆摘要',
      data: '导入与导出',
      trash: '回收站',
      night: '深色工作台',
    },
  ],
]
const names = Object.assign({ gallery: '界面总览' }, ...groups.map((g) => g[2]))
export const labelOf = (name) => names[name] || '知流'
export function preset(scene, dark = false) {
  if (!Object.hasOwn(names, scene)) scene = 'login'
  const member = (...ids) => ids.includes(scene)
  const auth = Object.hasOwn(groups[0][2], scene)
  const view = member('gallery', 'site')
    ? scene
    : auth
      ? 'auth'
      : member('draft', 'organize', 'save')
        ? 'draft'
        : member('compare', 'revision', 'diff')
          ? 'review'
          : 'work'
  const layer = member(
    'search',
    'none',
    'create',
    'folder',
    'move',
    'remove',
    'outline',
    'tags',
    'files',
    'links',
    'versions',
    'conflict',
    'history',
    'trace',
    'organize',
    'save',
    'account',
    'profile',
    'email',
    'appearance',
    'mind',
    'memory',
    'data',
    'trash',
    'quick',
  )
    ? scene
    : null
  const ai = member('desk', 'chat', 'welcome', 'history', 'trace', 'brief', 'retry', 'night')
  return {
    scene,
    view,
    dark: scene === 'night' || dark,
    layer,
    ai,
    note: scene === 'code' ? 'api' : 'space',
    focus: scene === 'focus',
    empty: scene === 'empty',
    library: !member('empty', 'focus'),
    drawer: scene === 'library' ? 'library' : ai && !member('desk', 'night') ? 'ai' : null,
    open: ['design', 'dev'],
    selected: null,
    chat: member('welcome', 'retry', 'brief') ? scene : 'chat',
    compare: scene,
    selection: '我先看见了船，然后才看见水。',
    anchor: null,
  }
}

export const initialFolders = [
  { id: 'design', name: '设计随笔' },
  { id: 'dev', name: '技术手记' },
  { id: 'read', name: '阅读摘录' },
  { id: 'life', name: '日常观察' },
  { id: 'project', name: '项目档案' },
]
export const intro =
  '我先看见了船，然后才看见水。船不过寥寥几笔，水面甚至没有轮廓，可那一大片空白，让人觉得这条江很宽。'
export const rewrite =
  '第一眼望过去，江上只有一叶小舟。等视线沿着船尾的几道波纹慢慢移开，才发现那片没落墨的地方，原来都是水。'
const article = [
  ['p', intro],
  ['image', '江上行舟，近岸的松枝与远处的小船'],
  ['h', '空白也有形状'],
  [
    'p',
    '试着遮住左边的松树，画面立刻松散了。再把右边的小船挡住，水面又变成了一片雾。树和船像两个支点，撑起了中间那段距离。',
  ],
  ['q', '一笔落在哪里，也就决定了空白从哪里开始。'],
  ['h', '视线在哪里停下'],
  [
    'p',
    '松枝向右伸，远山向左收。目光从近处走向远处，最后停在那个人影上。小船周围几乎没有别的东西，连水纹也只画了几道。',
  ],
  ['p', '把小船往岸边挪一点，它就成了树下的一个细节。把它放回江心，画面里便有了一段路。'],
  ['h', '把这个办法用在排版上'],
  [
    'p',
    '把一页手稿摊开，先找出最想让读者停下的那一句，试着给它多留一行。再退两步看看，标题、引文和正文之间的距离，能不能让人看出它们的关系。',
  ],
  ['list', '相关的文字靠近一些，让读者知道可以一口气读完。'],
  ['list', '在话题转换的地方多留一点空隙，给读者换气的时间。'],
  ['h', '下次看画时'],
  ['p', '先别急着数画了什么。选一处没有落笔的地方，看看是哪几笔让它成为了水、云，或一条通向远山的小路。'],
]
const technical = [
  ['p', '同一张封面，第一次打开需要下载，第二次能直接用本地副本吗？先看响应头里给出的有效期。'],
  ['h', '缓存还新鲜吗'],
  ['p', '下面这份响应允许浏览器把图片保留一小时。在这段时间里，普通请求通常可以直接复用本地副本。'],
  [
    'code',
    'HTTP/1.1 200 OK\nContent-Type: image/webp\nCache-Control: private, max-age=3600\nETag: "cover-v3"',
  ],
  ['h', '过期之后，先问有没有变化'],
  [
    'p',
    '浏览器可以在下一次请求里带上上次收到的 ETag。服务器确认内容没有变化时，只需返回 304，浏览器会继续使用原来的图片。',
  ],
  [
    'table',
    [
      ['请求时机', '响应状态', '图片来源'],
      ['首次获取', '200 OK', '服务器'],
      ['仍在有效期', '无需请求', '本地副本'],
      ['过期，内容相同', '304 Not Modified', '本地副本'],
      ['过期，内容有变', '200 OK', '服务器'],
    ],
  ],
  ['h', '一个小实验'],
  ['list', '打开浏览器的网络面板，保留缓存。'],
  ['list', '在同一页中重复加载这张图片，观察实际传输的大小。'],
]
const note = (id, folder, title, tags, blocks, star = false) => ({ id, folder, title, tags, blocks, star })
const short = (p, h, end) => [
  ['p', p],
  ['h', h],
  ['p', end],
]
export const initialNotes = [
  note('space', 'design', '山水画里的留白', ['美学', '构图'], article),
  note(
    'rhythm',
    'design',
    '版式中的节奏感',
    ['排版'],
    short(
      '把标题、引文、正文都放大，页面仍然没有重点。后来只动了两处间距，层次就出来了。',
      '把相关的放在一起',
      '图注靠近图片，段落靠近自己的小标题。更大的间隔留给话题的转折。',
    ),
  ),
  note(
    'blue',
    'design',
    '蓝色的温度',
    ['配色'],
    short(
      '在白纸上刷两条蓝色，一条掺一点灰，另一条留着原来的亮度。',
      '窗边的蓝',
      '早晨两条都显得清冷。到日落的时候，灰蓝已经接近窗外的山色。',
    ),
  ),
  note('api', 'dev', '读懂 HTTP 缓存', ['HTTP', '浏览器'], technical),
  note(
    'index',
    'dev',
    '搜索与倒排索引',
    ['检索'],
    short(
      '正着查，是从一本书里找词。倒过来，是从一个词找到所有写过它的书。',
      '从书末的索引说起',
      '把词条后面的一串页码换成笔记编号，就能初步理解检索为什么不必每次翻完所有正文。',
    ),
  ),
  note(
    'notes',
    'read',
    '《设计中的设计》摘录',
    ['阅读'],
    short(
      '读到关于日常物件的章节，停下来重新看了一遍桌上的杯子。',
      '重新观察日常',
      '试着只写下它带来的动作。手握住哪里，嘴唇碰到哪里，洗完以后水停在哪里。',
    ),
    true,
  ),
  note(
    'walk',
    'life',
    '沿江散步的七天',
    ['随笔'],
    short(
      '黄昏的渡口，江上有一艘船开过。水面留下一条慢慢变宽的线。',
      '第七天',
      '今天不拍照了。闭上眼，才听清远处传来的汽笛。',
    ),
  ),
  note(
    'plan',
    'project',
    '十二月写作计划',
    ['写作'],
    [
      ['p', '每周写一篇短观察，从一张具体的画或一件日常小事开始。'],
      ['h', '待写清单'],
      ['list', '山水画里的留白'],
      ['list', '桥下的倒影'],
      ['list', '同一扇窗的清晨和傍晚'],
    ],
    true,
  ),
]
export const templates = [
  ['空白笔记', []],
  ['会议记录', ['参会者', '议题', '关键讨论', '决定', '行动项与负责人']],
  ['项目主页', ['项目目标', '成功标准', '里程碑', '风险', '关联笔记']],
  ['阅读笔记', ['来源', '一句话总结', '核心观点', '重要摘录', '我的思考', '延伸关联']],
  ['决策记录', ['背景', '可选方案', '权衡', '最终决定', '复盘日期']],
]
export const asText = (note) => [note.title, ...note.blocks.map((b) => b[1])].join('\n')
export const chapters = [
  [
    '看见空白',
    '从一幅画开始，观察哪些地方没有落笔。',
    '把画摊在桌上，离远一点。先找到最深的一块墨色，再把目光移到它旁边的空白上。就在黑白交接的地方，我们开始辨认出岸线。',
    '如果用一张白纸盖住小船，剩下的空间像什么？把纸拿开，再想一想，水面是从哪一刻出现的。',
  ],
  [
    '为什么先看见小船',
    '用大小和疏密安排画面的重心。',
    '这条船很小，却独占了江心最开阔的一片水面。四周几乎没有别的笔触，视线自然就停在这里。',
    '试把它移到松树下。船的大小没有变化，远看却只剩下一个深色的小点。',
  ],
  [
    '远山、近树与距离',
    '比较前景和远景的墨色变化。',
    '近处的松针一根根看得见。越过江面，远山只剩一层淡淡的轮廓。两种墨色之间的距离，比尺子量出来的还要远。',
    '可以试着把远山描黑，看看它会不会朝你靠近。',
  ],
  [
    '把画面的节奏带到纸上',
    '把疏密关系换成文字间距。',
    '写下三行字。让前两行靠紧，第三行稍微离开一点。这时即使不看内容，也能猜出哪两句属于同一段。',
    '先把间距调好，再决定是否需要额外的分隔线。',
  ],
  [
    '练习：给一句话留白',
    '用一页手稿练习。',
    '找出手稿里最想让别人记住的一句话，给它上下各留出一行。退后一步，再看一次。',
    '如果每句都有一样宽的空白，那一句还会特别吗？',
  ],
]
