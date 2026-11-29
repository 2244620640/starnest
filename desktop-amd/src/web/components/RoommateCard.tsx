import { chibiSvg, ROOMMATE_BY_ID } from '../../shared/characters.ts';
import type { Mood, PetPack } from '../../shared/types.ts';
import { pickAction, SpritePlayer } from '../lib/pets.tsx';

/* ==========================================================================
 *  宿舍页共享的视图类型与文案
 *  注意：旧的「等级 / 经验 / 好感进度 / 每日任务」字段已在 Dorm 侧移除，
 *  这里只保留陪伴型界面真正会渲染的字段（多余字段由后端返回也允许，前端忽略）。
 * ========================================================================== */

/** GET /api/dorm/overview → roommates[] 的元素（页面只读到这几项） */
export interface RoommateView {
  id: string;
  name: string;
  displayName: string;
  nickname?: string;
  title: string;
  mood: Mood | string;
}

export const MOOD_META: Record<string, { label: string; emoji: string; tone: 'default' | 'accent' | 'ok' | 'warn' | 'err' }> = {
  idle: { label: '安静', emoji: '🌙', tone: 'default' },
  happy: { label: '愉快', emoji: '😊', tone: 'ok' },
  sleepy: { label: '困倦', emoji: '😴', tone: 'warn' },
  focus: { label: '专注', emoji: '🎯', tone: 'accent' },
  sad: { label: '低落', emoji: '💧', tone: 'err' },
  excited: { label: '兴奋', emoji: '✨', tone: 'ok' },
};

export function moodMeta(mood?: string) {
  return MOOD_META[mood ?? 'idle'] ?? MOOD_META.idle;
}

/** 住客立绘：有素材包用精灵图动画，否则回落到代码绘制的 SVG */
export function RoommatePortrait({
  roommateId,
  mood,
  pack,
  size = 96,
  className = '',
}: {
  roommateId: string;
  mood?: string;
  pack?: PetPack;
  size?: number;
  className?: string;
}) {
  const def = ROOMMATE_BY_ID.get(roommateId);
  const action = pickAction(pack, mood ?? 'idle');
  if (pack && action) {
    return (
      <div className={`dorm-portrait-sprite ${className}`} style={{ width: size }}>
        <SpritePlayer pack={pack} actionId={action.id} size={size} />
      </div>
    );
  }
  const svg = def ? chibiSvg(def.character, { mood: (mood as Mood) ?? 'idle' }) : '';
  return (
    <div className={`dorm-portrait-chibi ${className}`} style={{ width: size, height: size }}>
      <div dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  );
}

/* ==========================================================================
 *  住客卡片：像一张住客小档案 —— 立绘 + 名字 + 此刻在做什么 + 心情
 *  不显示等级 / 经验 / 好感条：这是陪伴，不是养成数值。
 * ========================================================================== */

export function RoommateCard({
  roommate,
  pack,
  active,
  statusLabel,
  statusTone = 'default',
  moodLine,
  onSelect,
}: {
  roommate: RoommateView;
  pack?: PetPack;
  active: boolean;
  statusLabel: string;
  statusTone?: 'default' | 'accent' | 'ok' | 'warn';
  moodLine?: string;
  onSelect: () => void;
}) {
  const def = ROOMMATE_BY_ID.get(roommate.id);
  const display = roommate.displayName || roommate.name;

  return (
    <article
      className={`roommate-card dormmate ${active ? 'active' : ''}`}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
      role="button"
      tabIndex={0}
      aria-pressed={active}
      title={`${display} · ${roommate.title}`}
    >
      <div className="roommate-portrait dormmate-portrait">
        {pack ? (
          <img className="dormmate-avatar" src={pack.avatar} alt={pack.name} loading="lazy" />
        ) : (
          <div
            className="dormmate-chibi"
            dangerouslySetInnerHTML={{ __html: def ? chibiSvg(def.character, { mood: (roommate.mood as Mood) ?? 'idle' }) : '' }}
          />
        )}
        <span className={`chip dormmate-status ${statusTone === 'default' ? '' : statusTone}`}>{statusLabel}</span>
      </div>

      <div className="dormmate-head">
        <span className="dormmate-name">{display}</span>
        {roommate.nickname ? <span className="dormmate-nick">「{roommate.nickname}」</span> : null}
      </div>
      <div className="dormmate-title">{roommate.title}</div>
      {moodLine ? <div className="dormmate-mood-line tiny muted">{moodLine}</div> : null}
    </article>
  );
}
