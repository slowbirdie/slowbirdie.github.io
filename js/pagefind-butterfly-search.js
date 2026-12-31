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
  var LIMIT = 20
  var DELAY = 250
  var EMPTY_TPL = '没有找到与「${query}」相关的内容'
  var STATS_TPL = '找到 ${hits} 条结果'

  var POST_URL_RE = /^\/(\d{4}\/\d{2}\/\d{2}|[a-f0-9]+)\//

  var currentPage = 0
  var allResults = []
  var currentTerm = ''

  var pfPromise = null
  var timer = null

  function $ (selector) { return document.querySelector(selector) }
  function $id (id) { return document.getElementById(id) }

  var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

  function esc (v) {
    return String(v).replace(/[&<>"']/g, function (c) { return ESC_MAP[c] })
  }

  function escRegExp (s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function highlight (text, term) {
    if (!term) return esc(text)
    var reg = new RegExp('(' + escRegExp(term) + ')', 'gi')
    return esc(text).replace(reg, '<mark class="search-keyword">$1</mark>')
  }

  function getPaginationConfig () {
    var enable = false
    var hitsPerPage = 8
    if (GLOBAL_CONFIG && GLOBAL_CONFIG.localSearch && GLOBAL_CONFIG.localSearch.pagination) {
      enable = !!GLOBAL_CONFIG.localSearch.pagination.enable
      hitsPerPage = GLOBAL_CONFIG.localSearch.pagination.hitsPerPage || 8
    }
    return { enable: enable, hitsPerPage: hitsPerPage }
  }

  function bundle () {
    if (!pfPromise) {
      pfPromise = import(BUNDLE).then(function (mod) {
        return mod.init ? mod.init().then(function () { return mod }) : mod
      })
    }
    return pfPromise
  }

  function stats (text) {
    var box = $id('local-search-stats')
    if (box) box.innerHTML = '<hr><div class="search-result-stats">' + esc(text) + '</div>'
  }

  function clear () {
    var results = $id('local-search-results')
    if (results) results.innerHTML = ''
    var box = $id('local-search-stats')
    if (box) box.innerHTML = ''
    var pagination = $id('local-search-pagination')
    if (pagination) pagination.style.display = 'none'
  }

  function renderPage (items, term, pg) {
    var results = $id('local-search-results')
    if (!results) return

    var sliced = pg.enable
      ? items.slice(currentPage * pg.hitsPerPage, (currentPage + 1) * pg.hitsPerPage)
      : items

    if (!sliced.length) {
      results.innerHTML = ''
      stats(EMPTY_TPL.replace('${query}', term))
      var pagination = $id('local-search-pagination')
      if (pagination) pagination.style.display = 'none'
      return
    }

    var html = sliced.map(function (data, index) {
      var globalIndex = pg.enable ? currentPage * pg.hitsPerPage + index : index
      var title = highlight((data.meta && data.meta.title) || data.url, term)
      var excerpt = (data.excerpt || '').replace(/<mark>/g, '<mark class="search-keyword">')
      return '<li class="local-search-hit-item" value="' + (globalIndex + 1) + '"><a href="' + esc(data.url) + '"><span class="search-result-title">' + title + '</span><p class="search-result">' + excerpt + '</p></a></li>'
    }).join('')

    results.innerHTML = '<ol class="search-result-list">' + html + '</ol>'
    stats(STATS_TPL.replace('${hits}', items.length))
    renderPagination(items.length, pg)

    if (window.pjax && window.pjax.refresh) window.pjax.refresh(results)
  }

  function renderPagination (totalItems, pg) {
    var pagination = $id('local-search-pagination')
    if (!pagination) return

    if (!pg.enable || totalItems <= pg.hitsPerPage) {
      pagination.style.display = 'none'
      return
    }

    var nbPages = Math.ceil(totalItems / pg.hitsPerPage)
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

  function run (term) {
    var spin = $id('loading-status')
    if (spin) spin.removeAttribute('hidden')

    var pg = getPaginationConfig()

    bundle().then(function (mod) { return mod.search(term) })
      .then(function (res) { return Promise.all(res.results.slice(0, LIMIT * 4).map(function (item) { return item.data() })) })
      .then(function (items) {
        return items.filter(function (data) { return POST_URL_RE.test(data.url || '') }).slice(0, LIMIT)
      })
      .then(function (items) {
        currentPage = 0
        allResults = items
        currentTerm = term
        renderPage(items, term, pg)
      })
      .catch(function (e) {
        console.error('Pagefind search error:', e)
        var results = $id('local-search-results')
        if (results) results.innerHTML = ''
        var box = $id('local-search-stats')
        if (box) box.innerHTML = '<hr><div class="search-result-stats">错误：' + esc(String(e && e.message ? e.message : e)) + '</div>'
      })
      .then(function () { if (spin) spin.setAttribute('hidden', 'hidden') })
  }

  function onInput () {
    var input = $('.local-search-input input')
    var term = input ? input.value.trim() : ''
    clearTimeout(timer)
    if (!term) { clear(); return }
    timer = setTimeout(function () { run(term) }, DELAY)
  }

  function onKey (e) { if (e.code === 'Escape') closeSearch() }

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
    setTimeout(function () { if (input) input.focus() }, 300)
    document.addEventListener('keydown', onKey)
  }

  function closeSearch () {
    var mask = $id('search-mask')
    var dialog = $('#local-search .search-dialog')
    if (!mask || !dialog) return

    if (window.btf) {
      btf.overflowPaddingR.remove()
      btf.animateOut(dialog, 'search_close 0.5s')
      btf.animateOut(mask, 'to_hide 0.5s')
    }
    document.removeEventListener('keydown', onKey)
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
          if (!isNaN(page) && allResults.length) {
            currentPage = page
            renderPage(allResults, currentTerm, getPaginationConfig())
          }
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
    unlock()
    bind()
    bundle() // 预加载 WASM，避免首次搜索时才下载编译
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
  window.addEventListener('pjax:complete', init)
})()
