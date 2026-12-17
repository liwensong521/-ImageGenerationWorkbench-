'use strict';

// Offline help, intentionally separate from project actions and their IPC.
(() => {
  const { workflow, faq } = window.projectGuideContent;
  const dialogId = 'projectGuide';
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  };
  const button = (label, action) => {
    const node = el('button', '', label);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };
  const normalize = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const paragraphs = (lines, cls = '') => lines.map(line => el('p', cls, line));
  const number = i => String(i + 1).padStart(2, '0');

  function promptCard(prompt, stepId) {
    const card = el('section', 'guide-example');
    const row = el('div', 'guide-example-title');
    const status = el('span', 'guide-feedback');
    status.setAttribute('role', 'status');
    const copy = button('复制话术', async () => {
      status.textContent = '';
      try {
        await navigator.clipboard.writeText(prompt.text);
        status.textContent = '已复制，未发送';
      } catch {
        status.textContent = '请选中下方文字手动复制';
      }
    });
    copy.dataset.guideCopy = stepId;
    copy.setAttribute('aria-label', '复制话术：' + prompt.title);
    row.append(el('h4', '', prompt.title), status, copy);
    card.append(row, el('p', 'guide-prompt', prompt.text));
    return card;
  }

  function makeWorkflow(panel) {
    const nav = el('nav', 'guide-steps');
    nav.setAttribute('aria-label', '操作步骤');
    const jump = el('select', 'guide-jump');
    jump.setAttribute('aria-label', '跳到步骤');
    const list = el('div', 'guide-reading');
    list.tabIndex = 0;
    list.setAttribute('aria-label', '中世纪像素背包操作示例');
    const steps = workflow.map((step, i) => {
      const article = el('article');
      article.dataset.guideStep = step.id;
      const heading = el('h3', '', step.title);
      heading.id = 'guide-heading-' + step.id;
      article.setAttribute('aria-labelledby', heading.id);
      heading.prepend(el('span', 'guide-count', number(i)));
      article.append(heading, ...paragraphs(step.body));
      if (step.prompts) article.append(...step.prompts.map(prompt => promptCard(prompt, step.id)));
      if (step.after) article.append(...paragraphs(step.after, 'guide-after'));
      if (step.caution) {
        const caution = el('p', 'guide-caution', step.caution);
        caution.prepend(el('strong', '', '留意'));
        article.append(caution);
      }
      const check = el('p', 'guide-check', step.check);
      check.prepend(el('strong', '', '核对'));
      article.append(check);
      list.append(article);
      const label = step.nav || step.title;
      const link = button(label, () => go(i));
      link.title = step.title;
      link.setAttribute('aria-controls', heading.id);
      link.prepend(el('span', '', number(i)));
      nav.append(link);
      jump.append(new Option(number(i) + '　' + label, step.id));
      return { article, link };
    });
    let current = -1;
    function highlight(index) {
      if (current === index) return;
      steps[current]?.link.removeAttribute('aria-current');
      const link = steps[index].link;
      link.setAttribute('aria-current', 'step');
      current = jump.selectedIndex = index;
      if (link.offsetTop < nav.scrollTop) nav.scrollTop = link.offsetTop;
      else if (link.offsetTop + link.offsetHeight > nav.scrollTop + nav.clientHeight) {
        nav.scrollTop = link.offsetTop + link.offsetHeight - nav.clientHeight;
      }
    }
    function go(index) {
      list.scrollTop = steps[index].article.offsetTop;
      highlight(index);
    }
    jump.addEventListener('change', () => go(jump.selectedIndex));
    list.addEventListener('scroll', () => {
      const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
      // Several short final steps may share the last scroll position. Keep the user's choice.
      if (atEnd && steps[current].article.offsetTop >= list.scrollTop) return;
      highlight(atEnd ? steps.length - 1 : Math.max(0, steps.findLastIndex(s => s.article.offsetTop <= list.scrollTop + 12)));
    });
    panel.append(nav, jump, list);
    highlight(0);
  }

  function makeFaq(panel) {
    const filters = el('div', 'guide-filters');
    const search = el('input');
    search.type = 'search';
    search.placeholder = '搜索问题，例如：按钮置灰、暂停、补存';
    search.setAttribute('aria-label', '搜索常见问题');
    const count = el('span');
    count.setAttribute('role', 'status');
    filters.append(search, count);
    const list = el('div', 'guide-questions');
    const entries = faq.map(item => {
      const entry = el('details');
      entry.dataset.guideFaq = item.id;
      const summary = el('summary', '', item.title);
      entry.append(summary, ...paragraphs(item.body));
      list.append(entry);
      return { id: item.id, entry, summary, text: normalize([item.title, ...item.keywords, ...item.body].join(' ')) };
    });
    const empty = el('p', 'guide-empty', '没有匹配的问题。换个关键词，或清空搜索查看全部。');
    list.append(empty);
    function filter() {
      const words = search.value.trim().split(/\s+/).map(normalize);
      let total = 0;
      for (const { entry, text } of entries) {
        entry.hidden = !words.every(word => text.includes(word));
        if (!entry.hidden) total++;
      }
      count.textContent = total + ' 个问题';
      empty.hidden = total > 0;
      list.scrollTop = 0;
    }
    search.addEventListener('input', filter);
    panel.append(filters, list);
    filter();
    return id => {
      const target = entries.find(q => q.id === id);
      if (!target) return;
      target.entry.open = true;
      target.summary.focus({ preventScroll: true });
      list.scrollTop = target.entry.offsetTop;
    };
  }

  function show(opener) {
    if (document.getElementById(dialogId)) return;
    const issue = opener.dataset.projectGuide;
    const dialog = el('dialog');
    dialog.id = dialogId;
    dialog.setAttribute('aria-labelledby', 'project-guide-title');
    const header = el('header');
    const title = el('h2', '', '项目操作指南');
    title.id = 'project-guide-title';
    const close = button('×', () => dialog.close());
    close.setAttribute('aria-label', '关闭操作指南');
    close.dataset.guideClose = '';
    header.append(title, el('span', 'guide-case', '示例 · 中世纪像素背包'), close);

    const tabs = el('div', 'guide-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '项目指南');
    dialog.append(header, tabs);
    const sections = ['操作流程', '常见问题'].map((label, i) => {
      const tab = button(label, () => select(i));
      tab.id = 'guide-tab-' + i;
      tab.setAttribute('role', 'tab');
      const panel = el('div', i ? 'guide-faq' : 'guide-flow');
      panel.id = 'guide-panel-' + i;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      tab.setAttribute('aria-controls', panel.id);
      tabs.append(tab);
      dialog.append(panel);
      return { tab, panel };
    });
    function select(index) {
      sections.forEach(({ tab, panel }, i) => {
        tab.tabIndex = index === i ? 0 : -1;
        tab.setAttribute('aria-selected', String(index === i));
        panel.hidden = index !== i;
      });
      if (dialog.open) sections[index].tab.focus({ preventScroll: true });
    }
    tabs.addEventListener('keydown', event => {
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      const index = sections.findIndex(s => s.tab === event.target);
      if (index < 0) return;
      if (event.key === 'Home') select(0);
      else if (event.key === 'End') select(1);
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') select(1 - index);
      else return;
      event.preventDefault();
    });

    makeWorkflow(sections[0].panel);
    const reveal = makeFaq(sections[1].panel);
    const initial = issue ? 1 : 0;
    select(initial);
    sections[initial].tab.autofocus = true;
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        dialog.close();
      }
    });
    dialog.addEventListener('click', event => event.stopPropagation());
    dialog.addEventListener('close', () => {
      dialog.remove();
      // A project refresh can replace a contextual link while help is open.
      const back = opener.isConnected ? opener : document.querySelector('#batch-project-header [data-project-guide]');
      if (!document.querySelector('dialog:modal')) back?.focus({ preventScroll: true });
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    if (issue) reveal(issue);
  }

  document.addEventListener('click', event => {
    const opener = event.target.closest('button[data-project-guide]');
    if (!opener || opener.disabled) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    show(opener);
  });
})();
