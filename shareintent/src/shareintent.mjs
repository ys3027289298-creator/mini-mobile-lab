
// 分享：内容组装、渠道能力、降级、回执
export function build(kind, payload) {
  if (kind === "text") return { type: "text", text: payload.text ?? "" };
  if (kind === "image") return { type: "image", url: payload.url };
  return { type: "link", url: payload.url, title: payload.title ?? payload.url };
}

// 渠道：不同渠道能接受的类型不同，不支持的要降级
export function degrade(content, channel) {
  const support = { wechat: ["text", "link", "image"], sms: ["text"], email: ["text", "link"] };
  const caps = support[channel] ?? ["text"];
  if (caps.includes(content.type)) return { ok: true, content };
  if (caps.includes("link") && content.type === "image") {
    return { ok: true, content: { type: "link", url: content.url } };
  }
  return { ok: true, content: { type: "text", text: content.url ?? "" } };
}

// 回执：分享成功要有回调，回调里带渠道，回执的幂等键由渠道加内容定出
export function receipt(channel, content) {
  return { key: `${channel}:${content.type}:${content.url ?? content.text}`, ok: true };
}
