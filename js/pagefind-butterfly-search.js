/*!
 * pagefind-butterfly-search.js
 *
 * 用 Pagefind 的内核接管 Butterfly 主题自带的搜索弹窗：
 * 保留主题原有的弹窗 DOM、动画与快捷键，只把检索与结果渲染换成 Pagefind。
 *
 * 注意：脚本依赖主题运行时的 btf 对象（animateIn / animateOut / overflowPaddingR）。
 */
(function () {
  'use strict'

  var BASE = ''
  try {
    BASE = new URL(document.currentScript.src).pathname.replace(/\/js\/.*$/, '')
  } catch (e) {
    BASE = ''
  }

  var BUNDLE = BASE + '/pagefind/pagefind.js'
  var LIMIT = 20
  var DELAY = 250
  var EMPTY_TPL = '没有找到与「${query}」相关的内容'
  var STATS_TPL = '找到 ${hits} 条结果'

  // 只保留文章页面（URL 匹配 /YYYY/MM/DD/ 格式），排除归档/分类/标签/404 等非文章页面
  var POST_URL_RE = /^\/\d{4}\/\d{2}\/\d{2}\//

  // 分页配置：运行时从 GLOBAL_CONFIG 动态读取，避免 GLOBAL_CONFIG 未定义导致问题
  var getPaginationConfig = function () {
    var enable = false
    var hitsPerPage = 8
    if (typeof GLOBAL_CONFIG !== 'undefined' && GLOBAL_CONFIG.localSearch && GLOBAL_CONFIG.localSearch.pagination) {
      enable = !!GLOBAL_CONFIG.localSearch.pagination.enable
      hitsPerPage = GLOBAL_CONFIG.localSearch.pagination.hitsPerPage || 8
    }
    return { enable: enable, hitsPerPage: hitsPerPage }
  }

  // 分页状态（模块级）
  var currentPage = 0
  var allResults = []
  var currentTerm = ''

  var pfPromise = null
  var timer = null

  function $one (selector) {
    return document.querySelector(selector)
  }

  function $id (id) {
    return document.getElementById(id)
  }

  // 回显用户输入前必须转义，否则关键词会被当作 HTML 解析
  function esc (value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }

  // 高亮匹配关键词（参考原版 hexo-blog-search 的 highlightKeyword）
  function highlight (text, term) {
    if (!term) return esc(text)
    var reg = new RegExp('(' + escRegExp(term) + ')', 'gi')
    return esc(text).replace(reg, '<mark class="search-keyword">$1</mark>')
  }

  function escRegExp (str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function bundle () {
    if (!pfPromise) {
      pfPromise = import(BUNDLE)
        .then(function (mod) {
          return Promise.resolve(mod.init && mod.init()).then(function () {
            return mod
          })
        })
        .catch(function (e) {
          throw e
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

  // 渲染指定页的搜索结果
  function renderPage (items, term, pg) {
    var results = $id('local-search-results')
    if (!results) return

    // 分页切片
    var paginatedItems
    if (pg.enable) {
      paginatedItems = items.slice(currentPage * pg.hitsPerPage, (currentPage + 1) * pg.hitsPerPage)
    } else {
      paginatedItems = items
    }

    if (!paginatedItems.length) {
      results.innerHTML = ''
      stats(EMPTY_TPL.replace('${query}', term))
      var pagination = $id('local-search-pagination')
      if (pagination) pagination.style.display = 'none'
      return
    }

    var html = paginatedItems.map(function (data, index) {
      // 序号：分页模式下按全局索引，非分页模式按当前索引
      var globalIndex = pg.enable ? currentPage * pg.hitsPerPage + index : index
      var title = highlight((data.meta && data.meta.title) || data.url, term)
      var excerpt = (data.excerpt || '').replace(/<mark>/g, '<mark class="search-keyword">')
      return '<li class="local-search-hit-item" value="' + (globalIndex + 1) + '"><a href="' + esc(data.url) + '"><span class="search-result-title">' + title + '</span><p class="search-result">' + excerpt + '</p></a></li>'
    }).join('')

    results.innerHTML = '<ol class="search-result-list">' + html + '</ol>'
    stats(STATS_TPL.replace('${hits}', items.length))

    // 渲染分页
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
    var isFirstPage = currentPage === 0
    var isLastPage = currentPage === nbPages - 1

    var maxVisiblePages = 5
    var startPage = Math.max(0, currentPage - Math.floor(maxVisiblePages / 2))
    var endPage = Math.min(nbPages - 1, startPage + maxVisiblePages - 1)
    if (endPage - startPage + 1 < maxVisiblePages) {
      startPage = Math.max(0, endPage - maxVisiblePages + 1)
    }

    var parts = []
    if (nbPages > maxVisiblePages && startPage > 0) {
      parts.push('<li class="ais-Pagination-item ais-Pagination-item--page"><a class="ais-Pagination-link" href="#" data-page="0">1</a></li>')
      if (startPage > 1) {
        parts.push('<li class="ais-Pagination-item ais-Pagination-item--ellipsis"><span class="ais-Pagination-link">...</span></li>')
      }
    }

    for (var i = startPage; i <= endPage; i++) {
      if (i === currentPage) {
        parts.push('<li class="ais-Pagination-item ais-Pagination-item--page ais-Pagination-item--selected"><span class="ais-Pagination-link">' + (i + 1) + '</span></li>')
      } else {
        parts.push('<li class="ais-Pagination-item ais-Pagination-item--page"><a class="ais-Pagination-link" href="#" data-page="' + i + '">' + (i + 1) + '</a></li>')
      }
    }

    if (nbPages > maxVisiblePages && endPage < nbPages - 1) {
      if (endPage < nbPages - 2) {
        parts.push('<li class="ais-Pagination-item ais-Pagination-item--ellipsis"><span class="ais-Pagination-link">...</span></li>')
      }
      parts.push('<li class="ais-Pagination-item ais-Pagination-item--page"><a class="ais-Pagination-link" href="#" data-page="' + (nbPages - 1) + '">' + nbPages + '</a></li>')
    }

    var prevLink = isFirstPage
      ? '<span class="ais-Pagination-link ais-Pagination-link--disabled"><i class="fas fa-angle-left"></i></span>'
      : '<a class="ais-Pagination-link" href="#" data-page="' + (currentPage - 1) + '"><i class="fas fa-angle-left"></i></a>'
    var nextLink = isLastPage
      ? '<span class="ais-Pagination-link ais-Pagination-link--disabled"><i class="fas fa-angle-right"></i></span>'
      : '<a class="ais-Pagination-link" href="#" data-page="' + (currentPage + 1) + '"><i class="fas fa-angle-right"></i></a>'

    var listHtml = '<li class="ais-Pagination-item ais-Pagination-item--previousPage ' + (isFirstPage ? 'ais-Pagination-item--disabled' : '') + '">' + prevLink + '</li>' + parts.join('') + '<li class="ais-Pagination-item ais-Pagination-item--nextPage ' + (isLastPage ? 'ais-Pagination-item--disabled' : '') + '">' + nextLink + '</li>'

    // 查找或创建 <ul class="ais-Pagination-list">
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

    // 运行时动态读取分页配置，确保 GLOBAL_CONFIG 已定义
    var pg = getPaginationConfig()

    bundle()
      .then(function (mod) { return mod.search(term) })
      .then(function (res) {
        // 先获取所有结果数据（包含真正的 url 字段），再按文章 URL 过滤，最后取前 LIMIT 条
        return Promise.all(res.results.map(function (item) { return item.data() }))
          .then(function (items) {
            var posts = items.filter(function (data) {
              return POST_URL_RE.test(data.url || '')
            })
            return posts.slice(0, LIMIT)
          })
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
    var input = $one('.local-search-input input')
    var term = input ? input.value.trim() : ''
    clearTimeout(timer)
    if (!term) {
      clear()
      return
    }
    timer = setTimeout(function () { run(term) }, DELAY)
  }

  function onKey (event) {
    if (event.code === 'Escape') closeSearch()
  }

  function openSearch () {
    var mask = $id('search-mask')
    var dialog = $one('#local-search .search-dialog')
    var input = $one('.local-search-input input')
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
    var dialog = $one('#local-search .search-dialog')
    if (!mask || !dialog) return

    if (window.btf) {
      btf.overflowPaddingR.remove()
      btf.animateOut(dialog, 'search_close 0.5s')
      btf.animateOut(mask, 'to_hide 0.5s')
    }
    document.removeEventListener('keydown', onKey)
  }

  // 主题给 #loading-database 之后的所有兄弟节点设了 visibility: hidden，
  // 必须移掉这个提示节点，并让所有后续兄弟节点重新可见。
  function unlock () {
    var tip = $id('loading-database')
    if (!tip) return
    var sib = tip.nextElementSibling
    while (sib) {
      sib.style.visibility = 'visible'
      sib = sib.nextElementSibling
    }
    tip.remove()
  }

  function bind () {
    var button = $one('#search-button > .search')
    var close = $one('#local-search .search-close-button')
    var mask = $id('search-mask')
    // 用 onclick 赋值而非监听，pjax 换过 DOM 后重复绑定不会叠加
    if (button) button.onclick = openSearch
    if (close) close.onclick = closeSearch
    if (mask) mask.onclick = closeSearch

    // 分页点击事件委托
    var pagination = $id('local-search-pagination')
    if (pagination && !pagination.dataset.pfBound) {
      pagination.addEventListener('click', function (e) {
        e.preventDefault()
        var link = e.target.closest('a[data-page]')
        if (link) {
          var page = parseInt(link.dataset.page, 10)
          if (!isNaN(page) && allResults.length > 0) {
            currentPage = page
            var pg = getPaginationConfig()
            renderPage(allResults, currentTerm, pg)
          }
        }
      })
      pagination.dataset.pfBound = '1'
    }
  }

  function init () {
    if (!$id('local-search')) return
    unlock()
    bind()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }

  window.addEventListener('pjax:complete', init)
})()
