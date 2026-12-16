window.replyElement = function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
          }
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v === true) {
          node.setAttribute(k, '');
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  };
window.makeReplyRenderer = function(el, copyText) {
  function isSafeHref(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  /* -------------------------------------------------------------------------
   * Safe Pure-DOM Markdown Renderer
   * ------------------------------------------------------------------------- */
  function renderInlineTokens(text, parent) {
    const regex = /(\*\*([^*]+)\*\*|__([^_]+)__|`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(?<![*\w])\*([^*\n]+)\*(?!\*))/g;
    let last = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (match.index > last) {
        parent.appendChild(document.createTextNode(text.slice(last, match.index)));
      }
      if (match[2] !== undefined || match[3] !== undefined) {
        parent.appendChild(el('strong', { text: match[2] ?? match[3] }));
      } else if (match[4] !== undefined) {
        parent.appendChild(el('code', { className: 'md-inline-code', text: match[4] }));
      } else if (match[5] !== undefined && match[6] !== undefined) {
        if (isSafeHref(match[6])) {
          parent.appendChild(
            el('a', {
              className: 'md-link',
              href: match[6],
              target: '_blank',
              rel: 'noopener noreferrer',
              text: match[5],
            })
          );
        } else {
          parent.appendChild(document.createTextNode(match[5]));
        }
      } else if (match[7] !== undefined) {
        parent.appendChild(el('em', { text: match[7] }));
      }
      last = match.index + match[0].length;
    }
    if (last < text.length) {
      parent.appendChild(document.createTextNode(text.slice(last)));
    }
  }

  // Split only unescaped pipes outside inline code, including partially streamed rows.
  function cells(line) {
    const parts=[''];
    let code=false;
    for(const ch of line.trim()){
      const n=parts.length-1;
      if(ch==='|' && parts[n].endsWith('\\')) parts[n]=parts[n].slice(0,-1)+'|';
      else if(ch==='|' && !code) parts.push('');
      else { if(ch==='`')code=!code; parts[n]+=ch; }
    }
    if(parts[0]==='')parts.shift();
    if(parts.at(-1)==='')parts.pop();
    return parts.map(v=>v.trim());
  }
  function tableStart(lines,i) {
    if(!lines[i]?.includes('|') || !lines[i+1]?.includes('|'))return null;
    const rules=cells(lines[i+1]);
    return rules.length && rules.length===cells(lines[i]).length && rules.every(r=>/^:?-+:?$/.test(r)) ? rules : null;
  }
  function renderTable(rows,rules) {
    const table=el('table');
    if(rules.length>2)table.style.minWidth=(rules.length*9)+'em';
    const head=table.createTHead(),body=table.createTBody();
    rows.forEach((cells,index)=>{
      const row=(index?body:head).insertRow();
      rules.forEach((rule,col)=>{
        const cell=el(index?'td':'th',index?{}:{scope:'col'});
        cell.style.textAlign=rule.endsWith(':')?(rule.startsWith(':')?'center':'right'):'left';
        renderInlineTokens(cells[col]??'',cell);
        row.append(cell);
      });
    });
    return el('div',{className:'reply-table',tabindex:0,role:'region','aria-label':rows[0].join(', ')},[table]);
  }

  function renderMarkdown(rawText) {
    const container = el('div', { className: 'md-content' });
    const text = String(rawText ?? '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fence = line.match(/^```(.*)$/);
      if (fence) {
        const lang = fence[1] || 'code';
        const codeLines = [];
        i += 1;
        while (i < lines.length && !lines[i].startsWith('```')) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1; // skip closing fence
        const codeText = codeLines.join('\n');
        const copyBtn = el('button', {
          type: 'button',
          className: 'code-copy-btn',
          text: 'Copy',
          onClick: () => copyText(codeText, 'Code copied'),
        });
        container.appendChild(
          el('div', { className: 'code-block-wrap' }, [
            el('div', { className: 'code-block-header' }, [el('span', { text: lang }), copyBtn]),
            el('pre', { className: 'code-block-pre' }, [el('code', { text: codeText })]),
          ])
        );
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      if (/^\s*---+\s*$/.test(line)) { container.append(el('hr')); i++; continue; }
      const rules=tableStart(lines,i);
      if(rules){
        const rows=[cells(line)];
        i+=2;
        while(i<lines.length && lines[i].includes('|') && !lines[i].startsWith('```')){
          const row=cells(lines[i]);
          if(row.length!==rules.length && !lines[i].trimStart().startsWith('|'))break;
          rows.push(row);
          i++;
        }
        container.append(renderTable(rows,rules));
        continue;
      }
      // Headings
      const heading = line.match(/^#{1,6}\s+(.*)$/);
      if (heading) {
        const h = el('h4');
        renderInlineTokens(heading[1], h);
        container.appendChild(h);
        i += 1;
        continue;
      }

      // Bullet list
      if (/^\s*[-*•]\s+/.test(line)) {
        const ul = el('ul');
        while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
          const li = el('li');
          renderInlineTokens(lines[i].replace(/^\s*[-*•]\s+/, ''), li);
          ul.appendChild(li);
          i += 1;
        }
        container.appendChild(ul);
        continue;
      }

      // Numbered list
      if (/^\s*\d+[.)]\s+/.test(line)) {
        const ol = el('ol', {start:parseInt(line,10)});
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          const li = el('li');
          renderInlineTokens(lines[i].replace(/^\s*\d+[.)]\s+/, ''), li);
          ol.appendChild(li);
          i += 1;
        }
        container.appendChild(ol);
        continue;
      }

      // Paragraph (join adjacent normal lines)
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() && !tableStart(lines,i) &&
        !lines[i].startsWith('```') &&
        !/^\s*---+\s*$/.test(lines[i]) && !/^#{1,6}\s+/.test(lines[i]) &&
        !/^\s*[-*•]\s+/.test(lines[i]) &&
        !/^\s*\d+[.)]\s+/.test(lines[i])
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      const p = el('p');
      pLines.forEach((pl, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        renderInlineTokens(pl, p);
      });
      container.appendChild(p);
    }

    return container;
  }

  return renderMarkdown;
};
