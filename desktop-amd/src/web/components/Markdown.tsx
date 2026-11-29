import { useEffect, useMemo, useRef } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { copyText, useToast } from './ui.tsx';

marked.setOptions({ gfm: true, breaks: true });

const ALLOWED_TAGS = [
  'a', 'p', 'br', 'em', 'strong', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'img', 'del', 'input', 'sup', 'sub', 'span', 'div',
];
const ALLOWED_ATTR = ['href', 'src', 'alt', 'title', 'class', 'target', 'rel', 'checked', 'type', 'disabled'];

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
  if (node.tagName === 'INPUT') node.setAttribute('disabled', 'disabled');
});

function render(text: string): string {
  const raw = marked.parse(text ?? '', { async: false }) as string;
  return DOMPurify.sanitize(raw, { ALLOWED_TAGS, ALLOWED_ATTR });
}

/**
 * Markdown 渲染器：默认给每个代码块注入「复制」按钮。
 */
export function Markdown({ text, className = '', copyable = true }: { text: string; className?: string; copyable?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { push } = useToast();
  const html = useMemo(() => render(text), [text]);

  useEffect(() => {
    if (!copyable || !ref.current) return;
    const pres = Array.from(ref.current.querySelectorAll('pre'));
    const cleanups: Array<() => void> = [];
    for (const pre of pres) {
      if (pre.querySelector('.md-copy')) continue;
      const button = document.createElement('button');
      button.className = 'btn btn-ghost btn-sm code-copy';
      button.type = 'button';
      button.textContent = '复制';
      button.addEventListener('click', async () => {
        const code = pre.querySelector('code')?.textContent ?? pre.textContent ?? '';
        if (await copyText(code)) push('ok', '代码已复制');
      });
      pre.appendChild(button);
      cleanups.push(() => button.remove());
    }
    return () => cleanups.forEach((fn) => fn());
  }, [html, copyable, push]);

  return <div ref={ref} className={`md ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
