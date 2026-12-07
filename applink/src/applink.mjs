
// 深链：解析、参数、校验、未安装兜底
export function parse(url) {
  const m = String(url).match(/^([a-z]+):\/\/([^/?]+)(\/[^?]*)?(?:\?(.*))?$/i);
  if (!m) return { ok: false, reason: "bad_format" };
  const params = {};
  if (m[4]) for (const kv of m[4].split("&")) {
    const [k, v = ""] = kv.split("=");
    params[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return { ok: true, scheme: m[1].toLowerCase(), host: m[2], path: m[3] ?? "/", params };
}

// 校验：必须带来源和版本，缺一个就当无效
export function valid(link, required = ["from", "v"]) {
  const missing = required.filter((k) => !(k in link.params));
  return { ok: missing.length === 0, missing };
}

// 兜底：没装应用要跳到下载页，跳转地址由渠道参数定出
export function fallback(link, store) {
  if (link.ok) return { target: "app" };
  return { target: "store", url: store };
}

// 版本：低版本应用不认识新路径，要按版本分流
export function versioned(link, appVersion, minVersion) {
  const cmp = (a, b) => {
    const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] ?? 0, y = pb[i] ?? 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  };
  return { supported: cmp(appVersion, minVersion) >= 0 };
}
