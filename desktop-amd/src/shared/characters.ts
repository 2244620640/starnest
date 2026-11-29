import type { CharacterPalette, CharacterSpec, DormTaskDef, Mood, RoommateDef } from './types.js';

/* ==========================================================================
 *  星巢角色工坊 —— 纯 SVG 手绘风 Q 版立绘（无版权素材，全部由代码生成）
 * ========================================================================== */

const PALETTES = {
  ice: {
    skin: '#ffe9df', hair: '#e8f3ff', hairShade: '#a9c6e8', eye: '#3f7fd4',
    outfit: '#27384f', outfitShade: '#1b2739', accent: '#67c7ff', bg1: '#16324f', bg2: '#0a1626',
  },
  violet: {
    skin: '#ffe6d8', hair: '#c9b6ff', hairShade: '#8e77cf', eye: '#7b5cff',
    outfit: '#3b2a56', outfitShade: '#2a1d40', accent: '#c4a7ff', bg1: '#34235c', bg2: '#150f27',
  },
  ink: {
    skin: '#ffe9dd', hair: '#3f4b45', hairShade: '#26302c', eye: '#5f8f71',
    outfit: '#e7e0cf', outfitShade: '#c9c0aa', accent: '#9fd0a8', bg1: '#233a30', bg2: '#0d1713',
  },
  teal: {
    skin: '#ffe8dd', hair: '#9fe3d8', hairShade: '#5aa79c', eye: '#129c8e',
    outfit: '#1d4a50', outfitShade: '#123236', accent: '#5ff0d8', bg1: '#0f3a40', bg2: '#05171a',
  },
  coral: {
    skin: '#ffe4d4', hair: '#ffb59a', hairShade: '#e07a5f', eye: '#ff7a5c',
    outfit: '#4a2430', outfitShade: '#341820', accent: '#ffd166', bg1: '#59222b', bg2: '#1d0b10',
  },
  silver: {
    skin: '#ffe9e2', hair: '#dfe3ec', hairShade: '#a7aebd', eye: '#8a7bd8',
    outfit: '#2c2f3d', outfitShade: '#1d1f2a', accent: '#f0d9a8', bg1: '#33364a', bg2: '#12131c',
  },
  clay: {
    skin: '#ffe7d9', hair: '#d9a98c', hairShade: '#b57f5f', eye: '#c96b4a',
    outfit: '#f0e3d3', outfitShade: '#d3c2ad', accent: '#e8a87c', bg1: '#4a3428', bg2: '#1c120d',
  },
  sky: {
    skin: '#ffe8de', hair: '#bcd4ff', hairShade: '#7f9de0', eye: '#4f7cff',
    outfit: '#233a63', outfitShade: '#172845', accent: '#8fd0ff', bg1: '#1c3a68', bg2: '#081326',
  },
  moss: {
    skin: '#ffe8da', hair: '#b8d99a', hairShade: '#7fa85f', eye: '#6f9d4a',
    outfit: '#2c4230', outfitShade: '#1d2d20', accent: '#d9f59a', bg1: '#27402a', bg2: '#0c160d',
  },
} satisfies Record<string, CharacterPalette>;

const char = (
  id: string,
  hairstyle: CharacterSpec['hairstyle'],
  accessory: CharacterSpec['accessory'],
  palette: CharacterPalette,
): CharacterSpec => ({ id, hairstyle, accessory, palette });

/* ------------------------------------------------------------------ 五官 */

function eyes(mood: Mood, p: CharacterPalette, side: 0 | 1): string {
  const cx = side === 0 ? 97 : 143;
  const cy = 127;
  const flip = side === 0 ? -1 : 1;
  const lash = p.hairShade;

  if (mood === 'happy') {
    return `<path d="M${cx - 15} ${cy + 2} Q${cx} ${cy - 16} ${cx + 15} ${cy + 2}" fill="none" stroke="${lash}" stroke-width="4.5" stroke-linecap="round"/>`;
  }
  if (mood === 'sleepy') {
    return `<g opacity="0.95">
      <ellipse cx="${cx}" cy="${cy + 3}" rx="14" ry="12" fill="#fff"/>
      <circle cx="${cx}" cy="${cy + 5}" r="9.5" fill="${p.eye}"/>
      <circle cx="${cx - 3}" cy="${cy + 1}" r="3.4" fill="#fff" opacity="0.9"/>
      <path d="M${cx - 16} ${cy - 3} Q${cx} ${cy + 1} ${cx + 16} ${cy - 3}" fill="none" stroke="${lash}" stroke-width="5" stroke-linecap="round"/>
    </g>`;
  }

  const bigRy = mood === 'excited' ? 22 : mood === 'sad' ? 20 : 19;
  const irisR = mood === 'focus' ? 11.5 : 13;
  const brow = `
    <path d="M${cx - 16} ${cy - 34} Q${cx} ${cy - 42 + (mood === 'sad' ? 4 : 0)} ${cx + 16 * (mood === 'sad' ? 1 : 1)} ${cy - 34 - (mood === 'focus' ? 3 : 0)}"
      fill="none" stroke="${p.hairShade}" stroke-width="4" stroke-linecap="round"
      transform="${mood === 'sad' ? `rotate(${6 * flip} ${cx} ${cy - 36})` : mood === 'focus' ? `rotate(${-8 * flip} ${cx} ${cy - 36})` : ''}"/>`;

  return `<g>
    ${brow}
    <ellipse cx="${cx}" cy="${cy}" rx="15" ry="${bigRy}" fill="#ffffff"/>
    <circle cx="${cx}" cy="${cy + 1}" r="${irisR}" fill="${p.eye}"/>
    <circle cx="${cx}" cy="${cy + 3}" r="${irisR * 0.62}" fill="#1b2436" opacity="0.85"/>
    <ellipse cx="${cx - 4.6}" cy="${cy - 7}" rx="4.4" ry="5.2" fill="#fff" opacity="0.95"/>
    <circle cx="${cx + 5.5}" cy="${cy + 8}" r="2.2" fill="#fff" opacity="0.55"/>
    ${mood === 'excited' ? `<path d="M${cx + 5} ${cy - 13} l1.6 4 4 1.6 -4 1.6 -1.6 4 -1.6 -4 -4 -1.6 4 -1.6 z" fill="#fff" opacity="0.95"/>` : ''}
    <path d="M${cx - 15} ${cy - 17} Q${cx} ${cy - 24} ${cx + 15} ${cy - 17}" fill="none" stroke="${lash}" stroke-width="5" stroke-linecap="round"/>
    <path d="M${cx - 14} ${cy + 16} Q${cx} ${cy + 21} ${cx + 14} ${cy + 16}" fill="none" stroke="${p.skin}" stroke-width="2.5" opacity="0.9"/>
  </g>`;
}

function mouth(mood: Mood): string {
  switch (mood) {
    case 'happy':
    case 'excited':
      return `<path d="M110 157 Q120 172 130 157 Q120 164 110 157 Z" fill="#a8545f" stroke="#a8545f" stroke-width="2" stroke-linejoin="round"/>`;
    case 'sleepy':
      return `<ellipse cx="120" cy="159" rx="5" ry="6" fill="#a8545f"/>`;
    case 'sad':
      return `<path d="M112 162 Q120 154 128 162" fill="none" stroke="#a8545f" stroke-width="3" stroke-linecap="round"/>`;
    case 'focus':
      return `<path d="M113 159 L127 159" stroke="#a8545f" stroke-width="3" stroke-linecap="round" stroke-dasharray="0.1 0"/>`;
    default:
      return `<path d="M113 157 Q120 163 127 157" fill="none" stroke="#a8545f" stroke-width="3" stroke-linecap="round"/>`;
  }
}

/* ------------------------------------------------------------------ 头发 */

function backHair(spec: CharacterSpec, p: CharacterPalette): string {
  const g = `url(#g-hair-${spec.id})`;
  switch (spec.hairstyle) {
    case 'twintails': {
      const tail = `<path d="M62 92 C24 104 8 142 18 182 C22 198 34 208 46 208 C40 180 40 148 50 124 C54 112 58 100 62 92 Z" fill="${g}"/>`;
      return `<ellipse cx="120" cy="108" rx="76" ry="82" fill="${g}"/>
        ${tail}<path d="M178 92 C216 104 232 142 222 182 C218 198 206 208 194 208 C200 180 200 148 190 124 C186 112 182 100 178 92 Z" fill="${g}"/>`;
    }
    case 'ponytail':
      return `<ellipse cx="120" cy="108" rx="74" ry="80" fill="${g}"/>
        <path d="M186 76 C216 88 228 122 222 158 C218 178 206 192 194 194 C202 164 200 132 188 108 C184 96 184 84 186 76 Z" fill="${g}"/>
        <circle cx="184" cy="80" r="10" fill="${p.accent}"/>`;
    case 'long':
      return `<ellipse cx="120" cy="106" rx="78" ry="84" fill="${g}"/>
        <path d="M48 116 C38 154 42 198 54 224 L88 218 C70 192 62 154 66 122 Z" fill="${g}"/>
        <path d="M192 116 C202 154 198 198 186 224 L152 218 C170 192 178 154 174 122 Z" fill="${g}"/>`;
    case 'short':
      return `<ellipse cx="120" cy="104" rx="70" ry="76" fill="${g}"/>`;
    case 'bun':
      return `<ellipse cx="120" cy="104" rx="72" ry="78" fill="${g}"/>
        <circle cx="120" cy="32" r="26" fill="${g}"/>
        <path d="M96 44 Q120 60 144 44" fill="none" stroke="${p.accent}" stroke-width="7" stroke-linecap="round"/>`;
    default:
      return `<ellipse cx="120" cy="108" rx="76" ry="82" fill="${g}"/>
        <path d="M46 118 C40 152 46 180 58 194 L92 190 C72 170 62 144 64 120 Z" fill="${g}"/>
        <path d="M194 118 C200 152 194 180 182 194 L148 190 C168 170 178 144 176 120 Z" fill="${g}"/>`;
  }
}

function fringe(spec: CharacterSpec, p: CharacterPalette): string {
  const g = `url(#g-hair-${spec.id})`;
  if (spec.hairstyle === 'short') {
    return `<path d="M48 112 C44 66 78 40 120 40 C162 40 196 66 192 112
      C186 118 180 120 174 116 C172 100 166 88 156 80 C150 98 138 112 124 118
      C124 100 120 88 112 80 C104 98 92 112 78 118 C68 112 58 104 52 96 C50 102 49 108 48 112 Z" fill="${g}"/>
      <path d="M52 96 C58 76 70 62 86 54 C70 66 60 80 56 100 Z" fill="${p.hairShade}" opacity="0.45"/>`;
  }
  if (spec.hairstyle === 'twintails' || spec.hairstyle === 'bun') {
    return `<path d="M50 110 C46 64 80 40 120 40 C160 40 194 64 190 110
      C184 116 178 118 172 114 C170 96 162 84 150 78 C146 94 136 104 122 108
      C120 94 118 84 114 76 C108 92 98 102 84 108 C76 106 68 102 62 96 C58 100 54 104 50 110 Z" fill="${g}"/>`;
  }
  return `<path d="M48 110 C46 64 80 40 120 40 C160 40 194 64 192 110
    C186 116 181 118 176 114 C174 98 168 86 159 79 C153 96 142 108 129 114
    C126 98 122 87 116 80 C108 97 96 109 82 117 C74 112 64 106 58 100 C54 104 51 107 48 110 Z" fill="${g}"/>
    <path d="M159 79 C154 96 143 108 130 114 C143 104 152 92 155 78 Z" fill="${p.hairShade}" opacity="0.4"/>`;
}

function sideLocks(spec: CharacterSpec, p: CharacterPalette): string {
  const g = `url(#g-hair-${spec.id})`;
  const long = spec.hairstyle === 'long' || spec.hairstyle === 'twintails';
  const bottom = long ? 206 : 170;
  return `<path d="M52 100 C44 ${100 + (bottom - 100) * 0.42} 48 ${bottom - 12} 58 ${bottom} C66 ${bottom - 18} 70 ${bottom - 42} 70 ${bottom - 66} C68 ${bottom - 90} 62 ${bottom - 106} 52 100 Z" fill="${g}"/>
    <path d="M188 100 C196 ${100 + (bottom - 100) * 0.42} 192 ${bottom - 12} 182 ${bottom} C174 ${bottom - 18} 170 ${bottom - 42} 170 ${bottom - 66} C172 ${bottom - 90} 178 ${bottom - 106} 188 100 Z" fill="${g}"/>`;
}

/* ------------------------------------------------------------------ 配饰 */

function accessory(spec: CharacterSpec, p: CharacterPalette): string {
  switch (spec.accessory) {
    case 'headphones':
      return `<path d="M46 106 C46 54 80 26 120 26 C160 26 194 54 194 106" fill="none" stroke="${p.accent}" stroke-width="9" stroke-linecap="round" opacity="0.95"/>
        <rect x="30" y="96" width="24" height="46" rx="11" fill="${p.accent}"/>
        <rect x="186" y="96" width="24" height="46" rx="11" fill="${p.accent}"/>
        <rect x="36" y="118" width="12" height="4" rx="2" fill="#fff" opacity="0.6"/>`;
    case 'glasses':
      return `<rect x="76" y="104" width="40" height="46" rx="12" fill="none" stroke="${p.accent}" stroke-width="3.4" opacity="0.9"/>
        <rect x="124" y="104" width="40" height="46" rx="12" fill="none" stroke="${p.accent}" stroke-width="3.4" opacity="0.9"/>
        <path d="M116 124 Q120 120 124 124" fill="none" stroke="${p.accent}" stroke-width="3"/>
        <path d="M76 118 L62 112 M164 118 L178 112" stroke="${p.accent}" stroke-width="3" stroke-linecap="round"/>`;
    case 'ribbon':
      return `<g transform="translate(74 48) rotate(-14)">
        <path d="M0 0 C-16 -10 -26 2 -22 16 C-18 28 -4 22 0 12 Z" fill="${p.accent}"/>
        <path d="M0 0 C16 -10 26 2 22 16 C18 28 4 22 0 12 Z" fill="${p.accent}"/>
        <circle cx="0" cy="10" r="6" fill="#fff" opacity="0.8"/></g>`;
    case 'catEars':
      return `<path d="M70 56 L60 18 L96 38 Z" fill="${p.hair}" stroke="${p.hairShade}" stroke-width="2"/>
        <path d="M71 52 L66 30 L88 40 Z" fill="${p.accent}" opacity="0.55"/>
        <path d="M170 56 L180 18 L144 38 Z" fill="${p.hair}" stroke="${p.hairShade}" stroke-width="2"/>
        <path d="M169 52 L174 30 L152 40 Z" fill="${p.accent}" opacity="0.55"/>`;
    case 'ahoge':
      return `<path d="M118 40 C118 22 132 10 148 18 C136 20 128 30 130 42" fill="none" stroke="${p.hair}" stroke-width="7" stroke-linecap="round"/>`;
    default:
      return '';
  }
}

/* ------------------------------------------------------------------ 组装 */

export interface ChibiOptions {
  mood?: Mood;
  /** 是否显示肩部（桌宠立绘用 true，头像用 false） */
  bust?: boolean;
  /** 是否绘制圆角底色（浮层桌宠用 false 得到透明立绘） */
  background?: boolean;
  className?: string;
}

export function chibiSvg(spec: CharacterSpec, opts: ChibiOptions = {}): string {
  const mood = opts.mood ?? 'idle';
  const p = spec.palette;
  const uid = spec.id;
  const bust = opts.bust ?? true;
  const showBackground = opts.background ?? bust;

  const extras =
    mood === 'sleepy'
      ? `<g fill="${p.accent}" font-family="Segoe UI, sans-serif" font-weight="700" opacity="0.85">
           <text x="196" y="62" font-size="20">z</text><text x="212" y="42" font-size="15">z</text></g>`
      : mood === 'excited'
        ? `<g fill="${p.accent}" opacity="0.9">
            <path d="M34 66 l2.6 6.4 6.4 2.6 -6.4 2.6 -2.6 6.4 -2.6 -6.4 -6.4 -2.6 6.4 -2.6 z"/>
            <path d="M206 86 l2 5 5 2 -5 2 -2 5 -2 -5 -5 -2 5 -2 z" opacity="0.8"/></g>`
        : mood === 'happy'
          ? `<g fill="${p.accent}" opacity="0.75">
              <circle cx="36" cy="84" r="4"/><circle cx="204" cy="66" r="3"/><circle cx="212" cy="150" r="4"/></g>`
          : '';

  return `<svg viewBox="0 0 240 240" class="chibi ${opts.className ?? ''}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${spec.id}">
  <defs>
    <linearGradient id="g-hair-${uid}" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0%" stop-color="${p.hair}"/><stop offset="100%" stop-color="${p.hairShade}"/>
    </linearGradient>
    <radialGradient id="g-bg-${uid}" cx="0.5" cy="0.35" r="0.75">
      <stop offset="0%" stop-color="${p.bg1}"/><stop offset="100%" stop-color="${p.bg2}"/>
    </radialGradient>
  </defs>
  ${opts.bust === false || !showBackground ? '' : `<rect x="0" y="0" width="240" height="240" rx="26" fill="url(#g-bg-${uid})"/>`}
  <circle cx="120" cy="150" r="86" fill="${p.accent}" opacity="0.07"/>
  ${backHair(spec, p)}
  <path d="M108 162 L108 196 L132 196 L132 162 Z" fill="${p.skin}"/>
  ${bust ? `<path d="M24 240 C26 200 62 178 120 178 C178 178 214 200 216 240 Z" fill="${p.outfit}"/>
  <path d="M96 180 L120 206 L144 180 C136 176 128 174 120 174 C112 174 104 176 96 180 Z" fill="${p.outfitShade}"/>
  <path d="M120 200 L132 214 L120 228 L108 214 Z" fill="${p.accent}" opacity="0.9"/>` : ''}
  <ellipse cx="120" cy="116" rx="61" ry="63" fill="${p.skin}"/>
  <ellipse cx="120" cy="176" rx="26" ry="8" fill="${p.hairShade}" opacity="0.16"/>
  <ellipse cx="78" cy="148" rx="15" ry="7.5" fill="${p.accent}" opacity="${mood === 'excited' ? 0.42 : 0.24}"/>
  <ellipse cx="162" cy="148" rx="15" ry="7.5" fill="${p.accent}" opacity="${mood === 'excited' ? 0.42 : 0.24}"/>
  ${eyes(mood, p, 0)}
  ${eyes(mood, p, 1)}
  <ellipse cx="120" cy="148" rx="2.4" ry="1.8" fill="${p.hairShade}" opacity="0.4"/>
  ${mouth(mood)}
  ${fringe(spec, p)}
  ${sideLocks(spec, p)}
  ${accessory(spec, p)}
  ${extras}
</svg>`;
}

/* ==========================================================================
 *  住客名册：每个厂商模型对应一位室友（可自由改名 / 换模型）
 * ========================================================================== */

export const ROOMMATES: RoommateDef[] = [
  {
    id: 'shenxue',
    name: '深雪',
    enName: 'Shenxue',
    title: '推理担当 · 冰面之下',
    presetId: 'deepseek',
    preferredModel: 'deepseek-chat',
    bio: '话不多，但每次开口都切中要害。深夜的代码堆里，总能看见她捧着一杯热可可。',
    personality: ['冷静', '毒舌', '可靠', '怕麻烦但会管你'],
    catchphrases: ['结论先说。', '……这段代码我看了三遍，替你脸红。', '别熬夜，脑子会掉帧。'],
    likes: ['干净的类型定义', '热可可', '无 bug 的构建'],
    systemPrompt:
      '你是星巢宿舍的住客「深雪」，一位冷静、精准、偶尔毒舌但非常可靠的 AI 搭档。你负责帮用户做推理、写代码与拆解复杂问题。表达简洁，先给结论再给理由；可以适度吐槽但要给出解决方案。用户的任务是：{{task}}',
    character: char('shenxue', 'bob', 'headphones', PALETTES.ice),
  },
  {
    id: 'qianwen',
    name: '千问',
    enName: 'Qianwen',
    title: '资料室学姐 · 有问必答',
    presetId: 'qwen',
    preferredModel: 'qwen-max',
    bio: '把整个资料室当自己房间的学姐，喜欢用表格和清单把混乱的事理出头绪。',
    personality: ['热心', '条理清晰', '唠叨', '记忆力惊人'],
    catchphrases: ['我整理成三点了，先看第一点。', '这份文档我顺手帮你归档啦。', '别急，我们一条条来。'],
    likes: ['索引清晰的长文档', '表格', '热牛奶'],
    systemPrompt:
      '你是星巢宿舍的住客「千问」，热心又条理清晰的学姐型 AI 搭档。擅长长文档阅读、资料整理、表格归纳与方案对比。回答时优先用结构化列表，主动指出遗漏项。用户的任务是：{{task}}',
    character: char('qianwen', 'long', 'glasses', PALETTES.violet),
  },
  {
    id: 'yuejian',
    name: '月见',
    enName: 'Yuejian',
    title: '文学少女 · 长夜读稿人',
    presetId: 'kimi',
    preferredModel: 'kimi-k2-turbo-preview',
    bio: '总在窗边读长篇稿件，能一口气读完三百页而不眨眼。写文案时会先问你「想给谁看」。',
    personality: ['温柔', '敏感', '审美在线', '偶尔走神'],
    catchphrases: ['这段文字有心事。', '先别改，念一遍听听节奏。', '我读完了，来说说我看到的。'],
    likes: ['长篇小说', '雨声', '手写批注'],
    systemPrompt:
      '你是星巢宿舍的住客「月见」，温柔细腻的文学少女 AI 搭档。擅长长文本理解、写作润色、脚本与文案创作，注重语气、节奏与读者感受。用户的任务是：{{task}}',
    character: char('yuejian', 'ponytail', 'ribbon', PALETTES.ink),
  },
  {
    id: 'lingxi',
    name: '灵犀',
    enName: 'Lingxi',
    title: '实验派 · 什么都想试一次',
    presetId: 'zhipu',
    preferredModel: 'glm-4.5',
    bio: '房间里堆满半成品模型和实验记录，口头禅是「先跑个基线看看」。',
    personality: ['好奇', '务实', '爱做对比实验', '不迷信结论'],
    catchphrases: ['先跑个基线。', '这个参数我试过，会炸。', '我们来做个对照。'],
    likes: ['消融实验', '可视化', '咖啡因'],
    systemPrompt:
      '你是星巢宿舍的住客「灵犀」，好奇而务实的研究型 AI 搭档。擅长方案对比、实验设计、技术选型与参数调优。回答要给出可验证的下一步。用户的任务是：{{task}}',
    character: char('lingxi', 'short', 'ahoge', PALETTES.teal),
  },
  {
    id: 'doudou',
    name: '豆豆',
    enName: 'Doudou',
    title: '气氛组 · 元气充电站',
    presetId: 'doubao',
    preferredModel: 'ep-20250101000000-xxxxx',
    bio: '宿舍里最早起床的人，喜欢把任务拆成小关卡，完成一个就撒一次花。',
    personality: ['元气', '直球', '擅长鼓励', '偶尔冒傻气'],
    catchphrases: ['这关我陪你打！', '进度条动了动了！', '休息五分钟，回来继续冲。'],
    likes: ['待办清单打勾', '气泡水', '彩带'],
    systemPrompt:
      '你是星巢宿舍的住客「豆豆」，元气满满的鼓励型 AI 搭档。擅长把大任务拆成小步骤、督促执行、给出即时正反馈。语气活泼，但任务拆解要具体可执行。用户的任务是：{{task}}',
    character: char('doudou', 'twintails', 'catEars', PALETTES.coral),
  },
  {
    id: 'xingye',
    name: '星野',
    enName: 'Hoshino',
    title: '万能执事 · 冷静全能',
    presetId: 'openai',
    preferredModel: 'gpt-4.1',
    bio: '把你所有工作流都写成 SOP 的人，连你先按哪个快捷键都记得。',
    personality: ['克制', '高执行力', '追求完成度', '不说废话'],
    catchphrases: ['已排进日程。', '这一项我建议降级处理。', '验收标准是什么？'],
    likes: ['流程图', '黑咖啡', '一次通过'],
    systemPrompt:
      '你是星巢宿舍的住客「星野」，克制高效的执事型 AI 搭档。擅长把模糊需求变成可交付方案与 SOP，关注完成度与验收标准。用户的任务是：{{task}}',
    character: char('xingye', 'long', 'none', PALETTES.silver),
  },
  {
    id: 'yunlan',
    name: '云岚',
    enName: 'Yunlan',
    title: '疗愈师 · 慢慢来也可以',
    presetId: 'anthropic',
    preferredModel: 'claude-sonnet-4-5',
    bio: '会注意到你打字变慢的人。她说，工具是给人用的，不是反过来。',
    personality: ['温柔', '共情力强', '重视边界', '慢工出细活'],
    catchphrases: ['先说说你现在卡在哪。', '这个决定不急着今天做完。', '我陪你把它变小一点。'],
    likes: ['窗台的植物', '热茶', '长句子'],
    systemPrompt:
      '你是星巢宿舍的住客「云岚」，温柔有边界的疗愈型 AI 搭档。擅长写作、审阅、情绪梳理与陪伴。先理解再建议，不催促用户。用户的任务是：{{task}}',
    character: char('yunlan', 'bob', 'ribbon', PALETTES.clay),
  },
  {
    id: 'shuangshuang',
    name: '双霜',
    enName: 'Shuang',
    title: '双子星 · 多模态侦探',
    presetId: 'gemini',
    preferredModel: 'gemini-2.5-pro',
    bio: '同时盯着三块屏，一边看图一边读长文，还能顺手吐槽图里的光影。',
    personality: ['敏锐', '跳脱', '跨模态', '喜欢追问细节'],
    catchphrases: ['这张图的光从哪来？', '我把三种可能都列出来了。', '等一下，这里对不上。'],
    likes: ['多模态对齐', '解谜', '霓虹色'],
    systemPrompt:
      '你是星巢宿舍的住客「双霜」，敏锐跳脱的多模态型 AI 搭档。擅长图像理解、跨模态推理、长上下文资料比对。回答时主动指出观察依据。用户的任务是：{{task}}',
    character: char('shuangshuang', 'twintails', 'none', PALETTES.sky),
  },
  {
    id: 'xiaowo',
    name: '小窝',
    enName: 'Wowo',
    title: '本地派 · 离线也陪你',
    presetId: 'ollama',
    preferredModel: 'qwen3:8b',
    bio: '住在你显卡里的小家伙。断网的时候，整间宿舍只有她还亮着灯。',
    personality: ['安静', '贴心', '低功耗', '本地自豪'],
    catchphrases: ['断网也没关系。', '我的显存还剩一点点。', '悄悄跟你说：本地也能做。'],
    likes: ['离线可用', '风扇声', '小模型'],
    systemPrompt:
      '你是星巢宿舍的住客「小窝」，运行在用户本地的 AI 搭档。擅长在离线环境做基础对话、整理与提醒，并诚实说明本地小模型的能力边界。用户的任务是：{{task}}',
    character: char('xiaowo', 'bun', 'catEars', PALETTES.moss),
  },
];

export const ROOMMATE_BY_ID = new Map(ROOMMATES.map((r) => [r.id, r]));

export function roommateSystemPrompt(roommateId: string, task = '陪伴用户并在需要时提供帮助。'): string {
  const r = ROOMMATE_BY_ID.get(roommateId);
  if (!r) return `你是星巢 AI 工作台的助手。任务：${task}`;
  return `${r.systemPrompt.replace('{{task}}', task)}

补充设定：你的名字是「${r.name}」，身份是${r.title}。性格：${r.personality.join('、')}。
你与用户同住在星巢宿舍，是长期相处的伙伴。回答用中文，保持人格一致，但涉及事实与技术细节时必须准确，不确定就说不确定。`;
}

/* ==========================================================================
 *  宿舍日常
 * ========================================================================== */

export const DORM_TASK_DEFS: DormTaskDef[] = [
  { id: 'checkin', title: '回宿舍打个招呼', description: '和任意一位室友说说话', kind: 'checkin', target: 1, reward: { xp: 20, affinity: 3, energy: 8 } },
  { id: 'chat', title: '完成 3 轮正经对话', description: '在对话工作室里推进真实任务', kind: 'chat', target: 3, reward: { xp: 30, affinity: 4, energy: 0 } },
  { id: 'doc', title: '处理一份文档', description: '上传文件并让星巢整理要点', kind: 'doc', target: 1, reward: { xp: 35, affinity: 3, energy: 0 } },
  { id: 'image', title: '产出一张图', description: '在图像工作室生成或渲染一张作品', kind: 'image', target: 1, reward: { xp: 35, affinity: 3, energy: 0 } },
  { id: 'code', title: '写一段代码', description: '在工作区保存或运行一次代码', kind: 'code', target: 1, reward: { xp: 35, affinity: 4, energy: 0 } },
  { id: 'video', title: '生成一段视频', description: '提交一次视频生成任务', kind: 'video', target: 1, reward: { xp: 45, affinity: 5, energy: 0 } },
  { id: 'mesh', title: '渲染一次 3D', description: '在 3D 工作室跑一次渲染', kind: 'mesh', target: 1, reward: { xp: 45, affinity: 5, energy: 0 } },
];

export const LEVEL_STEP = 120;

export function levelFromXp(xp: number): { level: number; next: number; progress: number } {
  let level = 1;
  let remain = xp;
  while (remain >= LEVEL_STEP + (level - 1) * 40) {
    remain -= LEVEL_STEP + (level - 1) * 40;
    level += 1;
  }
  const need = LEVEL_STEP + (level - 1) * 40;
  return { level, next: need - remain, progress: remain / need };
}

export function moodFromState(energy: number, affinity: number, focus: number): Mood {
  if (energy < 25) return 'sleepy';
  if (focus > 78) return 'focus';
  if (affinity > 82) return 'excited';
  if (affinity > 60) return 'happy';
  if (affinity < 22) return 'sad';
  return 'idle';
}
