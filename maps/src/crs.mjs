
// 坐标系：GCJ-02（国测局火星坐标，设备/国内地图服务常用）与 WGS-84（GPS 原始、多数地图底图用）
// 两套坐标系直接叠图会有几百米系统性偏移，整条轨迹偏向一侧，不是随机抖动。
// 标准公开转换公式，确定性计算：同样输入永远得到同样输出。

const A = 6378245; // 长半轴
const EE = 0.00669342162296594323; // 偏心率平方
const PI_X = Math.PI * 3000 / 180;

function outOfChina(lon, lat) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(lon, lat) {
  let ret = -100 + 2 * lon + 3 * lat + 0.2 * lat * lat + 0.1 * lon * lat + 0.2 * Math.sqrt(Math.abs(lon));
  ret += (20 * Math.sin(6 * lon * Math.PI) + 20 * Math.sin(2 * lon * Math.PI)) * 2 / 3;
  ret += (20 * Math.sin(lat * Math.PI) + 40 * Math.sin(lat / 3 * Math.PI)) * 2 / 3;
  ret += (160 * Math.sin(lat / 12 * Math.PI) + 320 * Math.sin(lat * PI_X / 180)) * 2 / 3;
  return ret;
}

function transformLon(lon, lat) {
  let ret = 300 + lon + 2 * lat + 0.1 * lon * lon + 0.1 * lon * lat + 0.1 * Math.sqrt(Math.abs(lon));
  ret += (20 * Math.sin(6 * lon * Math.PI) + 20 * Math.sin(2 * lon * Math.PI)) * 2 / 3;
  ret += (20 * Math.sin(lon * Math.PI) + 40 * Math.sin(lon / 3 * Math.PI)) * 2 / 3;
  ret += (150 * Math.sin(lon / 12 * Math.PI) + 300 * Math.sin(lon / 30 * Math.PI)) * 2 / 3;
  return ret;
}

// 返回 GCJ-02 相对 WGS-84 的偏移量 [dLon 度, dLat 度]；国境外偏移为 0
export function gcjDelta(lon, lat) {
  if (outOfChina(lon, lat)) return [0, 0];
  let dLat = transformLat(lon - 105, lat - 35);
  let dLon = transformLon(lon - 105, lat - 35);
  const radLat = lat / 180 * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sqrtMagic) * Math.PI);
  dLon = (dLon * 180) / (A / sqrtMagic * Math.cos(radLat) * Math.PI);
  return [dLon, dLat];
}

export function wgsToGcj(lon, lat) {
  const [dLon, dLat] = gcjDelta(lon, lat);
  return [lon + dLon, lat + dLat];
}

// 反算用迭代：正向变换在百米尺度上近似线性，一次迭代即可收敛到毫米级
export function gcjToWgs(lon, lat) {
  if (outOfChina(lon, lat)) return [lon, lat];
  let wgsLon = lon;
  let wgsLat = lat;
  for (let i = 0; i < 3; i++) {
    const [dLon, dLat] = gcjDelta(wgsLon, wgsLat);
    wgsLon = lon - dLon;
    wgsLat = lat - dLat;
  }
  return [wgsLon, wgsLat];
}
