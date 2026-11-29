import { useState } from 'react';
import { Icon } from '../icons.tsx';
import type { MediaOutput } from '../../../shared/types.ts';
import { previewModeOf } from './types.ts';

/**
 * 画廊里的媒体缩略/预览渲染：按 mime 分支，视频用 <video>，演示 SVG 用 <img>。
 * 产出文件可能被用户清理 / 后端重置 → <img>/<video> 加载失败时回退成占位块，避免破图。
 */
export function GalleryMedia({
  output,
  alt,
  variant = 'thumb',
}: {
  output: MediaOutput;
  alt: string;
  variant?: 'thumb' | 'preview';
}) {
  const [failed, setFailed] = useState(false);
  const mode = previewModeOf(output);

  if (failed) {
    return (
      <span className="gallery-media-fallback" title={`缩略图不可用：${output.url}`}>
        <Icon name="image" size={22} />
        <span className="tiny muted">文件已清理</span>
      </span>
    );
  }

  if (mode === 'image' || mode === 'svg') {
    return (
      <img
        src={output.url}
        alt={alt}
        loading={variant === 'thumb' ? 'lazy' : 'eager'}
        draggable={false}
        onError={() => setFailed(true)}
      />
    );
  }
  if (mode === 'video') {
    return variant === 'preview' ? (
      <video src={output.url} controls playsInline preload="metadata" onError={() => setFailed(true)} />
    ) : (
      <video src={output.url} muted playsInline preload="metadata" aria-label={alt} onError={() => setFailed(true)} />
    );
  }
  return (
    <span className="gallery-media-fallback" title={`${output.mime || '未知格式'} · 点击预览`}>
      <Icon name="cube" size={22} />
      <span className="tiny muted">点击预览</span>
    </span>
  );
}
