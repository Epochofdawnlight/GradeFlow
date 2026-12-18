<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import DOMPurify from 'dompurify';
import katex from 'katex';
import MarkdownIt from 'markdown-it';

const props = defineProps<{
  source: string;
}>();

const router = useRouter();

const markdown = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
});

function normalizeMarkdownMath(source: string) {
  return source
    .replace(/\\\[((?:.|\n|\r)*?)\\\]/g, (_match, content: string) => `$$${content}$$`)
    .replace(/\\\(((?:.|\n|\r)*?)\\\)/g, (_match, content: string) => `$${content}$`);
}

function installKatexPlugin(md: MarkdownIt) {
  md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    const src = state.src.slice(state.pos);
    const match = src.match(/^(\${1,2})([\s\S]+?)\1/);
    if (!match) {
      return false;
    }

    const [fullMatch, delimiter, content] = match;
    if (!content.trim()) {
      return false;
    }

    if (!silent) {
      const token = state.push('math_inline', 'math', 0);
      token.content = content;
      token.meta = { displayMode: delimiter.length === 2 };
    }

    state.pos += fullMatch.length;
    return true;
  });

  md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
    const start = state.bMarks[startLine] + state.tShift[startLine];
    const max = state.eMarks[startLine];
    const firstLine = state.src.slice(start, max).trim();

    if (!firstLine.startsWith('$$')) {
      return false;
    }

    let content = firstLine.slice(2);
    let nextLine = startLine;

    if (content.endsWith('$$') && content.length > 2) {
      content = content.slice(0, -2);
    } else {
      let found = false;
      while (++nextLine < endLine) {
        const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
        const lineEnd = state.eMarks[nextLine];
        const line = state.src.slice(lineStart, lineEnd);
        const closeIndex = line.indexOf('$$');

        if (closeIndex >= 0) {
          content += `\n${line.slice(0, closeIndex)}`;
          found = true;
          break;
        }

        content += `\n${line}`;
      }

      if (!found) {
        return false;
      }
    }

    if (silent) {
      return true;
    }

    state.line = nextLine + 1;

    const token = state.push('math_block', 'math', 0);
    token.block = true;
    token.content = content.trim();
    token.meta = { displayMode: true };
    token.map = [startLine, state.line];
    return true;
  });

  const renderMath = (content: string, displayMode: boolean) =>
    katex.renderToString(content, {
      throwOnError: false,
      displayMode,
      output: 'htmlAndMathml',
      strict: 'ignore',
    });

  md.renderer.rules.math_inline = (tokens, idx) =>
    renderMath(tokens[idx].content, Boolean(tokens[idx].meta?.displayMode));

  md.renderer.rules.math_block = (tokens, idx) =>
    `${renderMath(tokens[idx].content, true)}\n`;
}

installKatexPlugin(markdown);

const renderedHtml = computed(() =>
  DOMPurify.sanitize(markdown.render(normalizeMarkdownMath(props.source || '')), {
    ALLOWED_URI_REGEXP:
      /^(?:(?:https?|mailto|gradeflow):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
  }),
);

function handleMarkdownClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  const anchor = target?.closest('a');
  if (!anchor) return;
  const href = anchor.getAttribute('href') || '';
  if (!href.startsWith('gradeflow://')) return;
  event.preventDefault();
  try {
    const parsed = new URL(href);
    const host = parsed.hostname;
    const pathname = parsed.pathname.replace(/^\/+/, '');
    const routePath = pathname ? `/${host}/${pathname}` : `/${host}`;
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    void router.push({ path: routePath, query });
  } catch {
    // ignore malformed deep link
  }
}
</script>

<template>
  <div
    class="markdown-preview markdown-body"
    @click="handleMarkdownClick"
    v-html="renderedHtml"
  />
</template>

<style scoped>
.markdown-preview :deep(a[href^="gradeflow://"]) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 2px 4px 2px 0;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--accent-soft, rgba(14, 122, 124, 0.12));
  border: 1px solid rgba(var(--accent-rgb, 14, 122, 124), 0.28);
  color: var(--accent-ink, #0f5661);
  font-size: 12.5px;
  font-weight: 700;
  text-decoration: none;
  transition: all 0.15s ease;
}

.markdown-preview :deep(a[href^="gradeflow://"]:hover) {
  background: var(--accent-bright, #0e7a7c);
  color: #ffffff;
}
</style>
