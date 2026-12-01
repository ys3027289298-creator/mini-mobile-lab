
// 分享：目标筛选、文本与图片混合、取消、结果回传
export function createShare({ maxSize = 5 * 1024 * 1024 } = {}) {
  return {
    // 目标按能力过滤：不支持图片的目标不能出现在图片分享里
    targetsFor({ hasImage = false, hasText = true }, targets) {
      return targets.filter((t) => {
        if (hasImage && !t.supportsImage) return false;
        if (hasText && !t.supportsText) return false;
        return true;
      });
    },
    // 分享内容校验：尺寸与数量
    validate({ imageBytes = 0, images = 0, text = '' }) {
      const issues = [];
      if (imageBytes > maxSize) issues.push('image_too_large');
      if (images > 9) issues.push('too_many_images');
      if (!text && !images) issues.push('empty');
      return { ok: issues.length === 0, issues };
    },
    async share(target, payload, run) {
      const v = this.validate(payload);
      if (!v.ok) return { ok: false, reason: 'invalid', issues: v.issues };
      try {
        const r = await run(target, payload);
        return { ok: true, value: r };
      } catch (err) {
        // 用户取消不是失败，要区分
        if (err && err.code === 'USER_CANCELLED') return { ok: false, reason: 'cancelled' };
        return { ok: false, reason: 'error', error: err?.message };
      }
    },
  };
}
