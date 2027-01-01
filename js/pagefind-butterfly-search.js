/*!
 * pagefind-butterfly-search.js
 *
 * 用 Pagefind 内核替换 Butterfly 主题原生搜索的检索与结果渲染：
 * 保留主题原有弹窗 DOM、动画与快捷键，只换底层检索。
 *
 * 依赖运行时 btf 对象（animateIn / animateOut / overflowPaddingR）。
 */
(function () {
  'use strict'

  var BASE = ''
  try {
    BASE = new URL(document.currentScript.src).pathname.replace(/\/js\/.*$/, '')
  } catch (e) {}

  var BUNDLE = BASE + '/pagefind/pagefind.js'
  var DELAY = 250          // 输入防抖
  var SPIN_DELAY = 150     // loading 延迟显示，避免快速搜索闪烁
  var MAX_WINDOW = 80      // 无分页时的展示窗口上限，避免热门词命中几百篇时一次性 data() 全量
  var EMPTY_TPL = '没有找到与「${query}」相关的内容'
  var STATS_TPL = '找到 ${hits} 条结果'
  var STATS_LIMITED_TPL = '找到 ${hits} 条结果（显示前 ${shown} 条）'
  var ERROR_TPL = '搜索服务暂时不可用：${msg}'

  // 搜索状态（PJAX 换页后由 init() 重置）
  var searchState = {
    results: [],   // Pagefind SearchResult 引用数组（全量，不截断；翻页时才按需 data()）
    total: 0,      // 真实命中数（res.results.length）
    term: '',      // 当前搜索词，翻页/重渲染时用，不依赖 input.value
    page: 0        // 当前页（0-based）
  }
  var reqId = 0        // 统一代次：搜索/翻页/清空/PJAX 都会 ++，旧请求回调据此丢弃
  var pfPromise = null // Pagefind 加载单例（失败会重置以允许重试）
  var timer = null
  var spinTimer = null
  var keyBound = false

  var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

  function $ (selector) { return document.querySelector(selector) }
  function $id (id) { return document.getElementById(id) }

  function esc (v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ESC_MAP[c] })
  }

  function escRegExp (s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  /** 把任意 thrown value 转成人类可读的消息，避免 [object Object] / Error 字样 */
  function errMsg (e) {
    return (e && e.message) || (typeof e === 'string' && e) || '未知错误'
  }

  /**
   * 高亮原始文本。在原始串上匹配 term，命中段/非命中段分别转义后拼回，
   * 避免"先转义再匹配"破坏 &amp; 等实体。
   * split 的正则带捕获组：结果数组隔位交替，偶数位=非匹配段、奇数位=匹配段。
   */
  function highlight (text, term) {
    text = String(text == null ? '' : text)
    if (!term) return esc(text)
    var reg = new RegExp('(' + escRegExp(term) + ')', 'gi')
    return text.split(reg).map(function (s, i) {
      return i % 2 ? '<mark class="search-keyword">' + esc(s) + '</mark>' : esc(s)
    }).join('')
  }

  /**
   * Pagefind 的 excerpt 已是 HTML（含 <mark>）。统一 <mark> 的 class。
   * 正则要求 class 前有空白，区分 ` class=` 与 `data-class=`。
   */
  function sanitizeExcerpt (html) {
    var s = String(html == null ? '' : html)
    return s.replace(/<mark(?![^>]*\sclass=)/gi, '<mark class="search-keyword"')
  }

  /** 从 URL 提取末段作为标题 fallback（比显示整条 URL 友好） */
  function extractPathName (url) {
    if (!url) return ''
    try {
      var path = String(url).split(/[?#]/)[0]
      var parts = path.split('/').filter(Boolean)
      return parts.length ? decodeURIComponent(parts[parts.length - 1]) : url
    } catch (e) { return url }
  }

  function getPaginationConfig () {
    var enable = false
    var hitsPerPage = 8
    if (typeof GLOBAL_CONFIG !== 'undefined' &&
        GLOBAL_CONFIG.localSearch &&
        GLOBAL_CONFIG.localSearch.pagination) {
      enable = !!GLOBAL_CONFIG.localSearch.pagination.enable
      hitsPerPage = Math.max(1, GLOBAL_CONFIG.localSearch.pagination.hitsPerPage || 8)
    }
    // 分页关闭时用 Infinity 表达"无分页"，下游用 Number.isFinite 判断
    return { enable: enable, hitsPerPage: enable ? hitsPerPage : Infinity }
  }

  function bundle () {
    if (!pfPromise) {
      pfPromise = import(BUNDLE).then(function (mod) {
        // 兼容 default export / named exports 两种形态
        var api = mod && (mod.default || mod)
        return api && typeof api.init === 'function'
          ? api.init().then(function () { return api })
          : api
      }).catch(function (e) {
        pfPromise = null      // 失败重置，允许后续输入重试
        throw e
      })
    }
    return pfPromise
  }

  /** show=true 延迟显示（避免快速搜索闪烁）；show=false 立即隐藏并清挂起 timer */
  function setSpin (show) {
    clearTimeout(spinTimer)
    if (show) {
      spinTimer = setTimeout(function () {
        var el = $id('loading-status')
        if (el) el.removeAttribute('hidden')
      }, SPIN_DELAY)
    } else {
      var el = $id('loading-status')
      if (el) el.setAttribute('hidden', 'hidden')
    }
  }

  function stats (text) {
    var box = $id('local-search-stats')
    if (box) box.innerHTML = '<hr><div class="search-result-stats">' + esc(text) + '</div>'
  }

  function clearUI () {
    var results = $id('local-search-results')
    if (results) results.innerHTML = ''
    var box = $id('local-search-stats')
    if (box) box.innerHTML = ''
    var pagination = $id('local-search-pagination')
    if (pagination) pagination.style.display = 'none'
  }

  function resetState () {
    searchState.results = []
    searchState.total = 0
    searchState.term = ''
    searchState.page = 0
  }

  function renderItems (items, term, page, pg) {
    var results = $id('local-search-results')
    if (!results) return

    var html = items.map(function (data, index) {
      var globalIndex = Number.isFinite(pg.hitsPerPage)
        ? page * pg.hitsPerPage + index
        : index
      var titleText = (data.meta && data.meta.title) || extractPathName(data.url)
      var title = highlight(titleText, term)
      var excerpt = sanitizeExcerpt(data.excerpt || '')
      return '<li class="local-search-hit-item" value="' + (globalIndex + 1) + '"><a href="' + esc(data.url) + '"><span class="search-result-title">' + title + '</span><p class="search-result">' + excerpt + '</p></a></li>'
    }).join('')

    results.innerHTML = '<ol class="search-result-list">' + html + '</ol>'

    if (window.pjax && window.pjax.refresh) window.pjax.refresh(results)
  }

  function renderPagination (total, pg) {
    var pagination = $id('local-search-pagination')
    if (!pagination) return

    if (!pg.enable || !Number.isFinite(pg.hitsPerPage) || total <= pg.hitsPerPage) {
      pagination.style.display = 'none'
      return
    }

    var nbPages = Math.ceil(total / pg.hitsPerPage)
    var currentPage = searchState.page
    var isFirst = currentPage === 0
    var isLast = currentPage === nbPages - 1
    var maxVisible = 5
    var start = Math.max(0, currentPage - Math.floor(maxVisible / 2))
    var end = Math.min(nbPages - 1, start + maxVisible - 1)
    if (end - start + 1 < maxVisible) start = Math.max(0, end - maxVisible + 1)

    var parts = []
    if (nbPages > maxVisible && start > 0) {
      parts.push('<li class="ais-Pagination-item ais-Pagination-item--page"><a class="ais-Pagination-link" href="#" data-page="0">1</a></li>')
      if (start > 1) parts.push('<li class="ais-Pagination-item ais-Pagination-item--ellipsis"><span class="ais-Pagination-link">...</span></li>')
    }
    for (var i = start; i <= end; i++) {
      if (i === currentPage) {
        parts.push('<li class="ais-Pagination-item ais-Pagination-item--page ais-Pagination-item--selected"><span class="ais-Pagination-link">' + (i + 1) + '</span></li>')
      } else {
        parts.push('<li class="ais-Pagination-item ais-Pagination-item--page"><a class="ais-Pagination-link" href="#" data-page="' + i + '">' + (i + 1) + '</a></li>')
      }
    }
    if (nbPages > maxVisible && end < nbPages - 1) {
      if (end < nbPages - 2) parts.push('<li class="ais-Pagination-item ais-Pagination-item--ellipsis"><span class="ais-Pagination-link">...</span></li>')
      parts.push('<li class="ais-Pagination-item ais-Pagination-item--page"><a class="ais-Pagination-link" href="#" data-page="' + (nbPages - 1) + '">' + nbPages + '</a></li>')
    }

    var prev = isFirst
      ? '<span class="ais-Pagination-link ais-Pagination-link--disabled"><i class="fas fa-angle-left"></i></span>'
      : '<a class="ais-Pagination-link" href="#" data-page="' + (currentPage - 1) + '"><i class="fas fa-angle-left"></i></a>'
    var next = isLast
      ? '<span class="ais-Pagination-link ais-Pagination-link--disabled"><i class="fas fa-angle-right"></i></span>'
      : '<a class="ais-Pagination-link" href="#" data-page="' + (currentPage + 1) + '"><i class="fas fa-angle-right"></i></a>'

    var listHtml = '<li class="ais-Pagination-item ais-Pagination-item--previousPage' + (isFirst ? ' ais-Pagination-item--disabled' : '') + '">' + prev + '</li>' + parts.join('') + '<li class="ais-Pagination-item ais-Pagination-item--nextPage' + (isLast ? ' ais-Pagination-item--disabled' : '') + '">' + next + '</li>'

    var list = pagination.querySelector('ul.ais-Pagination-list')
    if (!list) {
      list = document.createElement('ul')
      list.className = 'ais-Pagination-list'
      pagination.appendChild(list)
    }
    list.innerHTML = listHtml
    pagination.style.display = ''
  }

  /**
   * 加载并渲染指定页。分页开启时按 hitsPerPage 切片；
   * 分页关闭时用 MAX_WINDOW 兜底，避免热门词命中几百篇时一次性 data() 全量。
   */
  function loadPage (page, id) {
    var pg = getPaginationConfig()
    var pageSize = Number.isFinite(pg.hitsPerPage) ? pg.hitsPerPage : MAX_WINDOW
    var start = page * pageSize
    var end = Math.min(start + pageSize, searchState.results.length)
    var refs = searchState.results.slice(start, end)

    if (!refs.length) {
      if (id === reqId) {
        clearUI()
        stats(EMPTY_TPL.replace('${query}', searchState.term))
      }
      return Promise.resolve()
    }

    return Promise.all(refs.map(function (r) { return r.data() })).then(function (items) {
      if (id !== reqId) return
      searchState.page = page
      renderItems(items, searchState.term, page, pg)

      var shown = Number.isFinite(pg.hitsPerPage)
        ? searchState.total
        : Math.min(searchState.total, MAX_WINDOW)
      if (shown < searchState.total) {
        stats(STATS_LIMITED_TPL.replace('${hits}', searchState.total).replace('${shown}', shown))
      } else {
        stats(STATS_TPL.replace('${hits}', searchState.total))
      }
      renderPagination(searchState.total, pg)
    })
  }

  function run (term) {
    var id = ++reqId
    setSpin(true)

    bundle().then(function (api) { return api.search(term) })
      .then(function (res) {
        if (id !== reqId) return
        var raw = (res && res.results) || []
        searchState.results = raw     // 保留引用，不截断；data() 按页懒加载
        searchState.total = raw.length
        searchState.term = term
        searchState.page = 0
        return loadPage(0, id)
      })
      .catch(function (e) {
        if (id !== reqId) return
        console.error('Pagefind search error:', e)
        resetState()                  // 清状态，避免 catch 后点分页拿旧结果重渲染
        clearUI()
        stats(ERROR_TPL.replace('${msg}', errMsg(e)))
      })
      .then(function () {
        if (id === reqId) setSpin(false)
      })
  }

  function goToPage (page) {
    if (!searchState.results.length) return
    var pg = getPaginationConfig()
    if (!Number.isFinite(pg.hitsPerPage)) return
    var nbPages = Math.ceil(searchState.total / pg.hitsPerPage)
    if (page < 0 || page >= nbPages || page === searchState.page) return

    var id = ++reqId
    setSpin(true)
    loadPage(page, id).then(
      function () { if (id === reqId) setSpin(false) },
      function (e) {
        if (id !== reqId) return
        console.error('Pagefind load page error:', e)
        // 翻页 data() 失败时给用户可见反馈，避免停在旧页无任何提示
        resetState()
        clearUI()
        stats(ERROR_TPL.replace('${msg}', errMsg(e)))
        setSpin(false)
      }
    )
  }

  function onInput () {
    var input = $('.local-search-input input')
    var term = input ? input.value.trim() : ''
    clearTimeout(timer)
    if (!term) {
      reqId++            // 让挂起的搜索/翻页失效
      resetState()
      clearUI()
      setSpin(false)     // 防止清空后 loading 卡住
      return
    }
    // 官方 best practice：debounce 前预热索引块，多次调用无冗余请求
    if (term.length >= 2) {
      bundle().then(function (api) {
        if (api && typeof api.preload === 'function') return api.preload(term)
      }).catch(function () {})
    }
    timer = setTimeout(function () { run(term) }, DELAY)
  }

  function onKey (e) {
    // isComposing：IME 组合态下按 Esc 是取消组合，不应关闭弹窗
    if (e.key === 'Escape' && !e.isComposing) closeSearch()
  }

  function openSearch () {
    var mask = $id('search-mask')
    var dialog = $('#local-search .search-dialog')
    var input = $('.local-search-input input')
    if (!mask || !dialog) return

    if (window.btf) {
      btf.overflowPaddingR.add()
      btf.animateIn(mask, 'to_show 0.5s')
      btf.animateIn(dialog, 'titleScale 0.5s')
    }

    if (input && !input.dataset.pfBound) {
      input.addEventListener('input', onInput)
      input.dataset.pfBound = '1'
    }
    // 与 titleScale 0.5s 动画耦合；避免在动画期间聚焦导致滚动跳动
    setTimeout(function () { if (input) input.focus() }, 300)

    if (!keyBound) {
      document.addEventListener('keydown', onKey)
      keyBound = true
    }
  }

  function closeSearch () {
    var mask = $id('search-mask')
    var dialog = $('#local-search .search-dialog')
    if (!mask || !dialog) return

    // 防止挂起的 150ms spin 在关闭动画里闪一下
    setSpin(false)

    if (window.btf) {
      btf.overflowPaddingR.remove()
      btf.animateOut(dialog, 'search_close 0.5s')
      btf.animateOut(mask, 'to_hide 0.5s')
    }
    if (keyBound) {
      document.removeEventListener('keydown', onKey)
      keyBound = false
    }
  }

  function unlock () {
    var tip = $id('loading-database')
    if (!tip) return
    var sib = tip.nextElementSibling
    while (sib) { sib.style.visibility = 'visible'; sib = sib.nextElementSibling }
    tip.remove()
  }

  function bind () {
    var button = $('#search-button > .search')
    var close = $('#local-search .search-close-button')
    var mask = $id('search-mask')
    if (button) button.onclick = openSearch
    if (close) close.onclick = closeSearch
    if (mask) mask.onclick = closeSearch

    var pagination = $id('local-search-pagination')
    if (pagination && !pagination.dataset.pfBound) {
      pagination.addEventListener('click', function (e) {
        e.preventDefault()
        var link = e.target.closest('a[data-page]')
        if (link) {
          var page = +link.dataset.page
          if (!isNaN(page)) goToPage(page)
        }
      })
      pagination.dataset.pfBound = '1'
    }

    var results = $id('local-search-results')
    if (results && !results.dataset.pfBound) {
      results.addEventListener('click', function (e) {
        if (e.target.closest('a')) closeSearch()
      })
      results.dataset.pfBound = '1'
    }
  }

  function init () {
    if (!$id('local-search')) return
    // 同步解锁：主题把 #loading-database 之后的兄弟节点设为 visibility:hidden，
    // 解锁必须立即发生，不能等 WASM 就绪，否则弹窗动画作用在不可见元素上。
    unlock()
    reqId++
    resetState()
    clearUI()
    setSpin(false)
    // pjax 换页时搜索弹窗 DOM 可能不在替换范围内，输入框会残留旧值；
    // 结果区已 clearUI、状态已 resetState，输入框也同步清空，
    // 避免「再次进入看到有值但结果区空」的不一致。
    var input = $('.local-search-input input')
    if (input) input.value = ''
    // PJAX 换页时旧 document 上可能残留 keydown 监听，清掉后由 openSearch 重新挂
    if (keyBound) {
      document.removeEventListener('keydown', onKey)
      keyBound = false
    }
    bind()
    // 预载 WASM/metadata，fire-and-forget；失败静默，下次输入会重试
    bundle().catch(function () {})
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
  window.addEventListener('pjax:complete', init)
})()