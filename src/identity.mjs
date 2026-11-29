import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// 合成连接身份：演练内的连接令牌与报文签名均为本地合成，
// 只用于验证调度行为，不对应任何真实密钥体系。

function hmac(key, text) {
  return createHmac('sha256', key).update(text).digest('hex');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// 内容指纹：演练报文的合成摘要
export function contentDigest(content) {
  return createHash('sha256').update(String(content)).digest('hex').slice(0, 16);
}

// 签发连接令牌：站点在某时间区间内可凭令牌连接入口
export function issueConnection(secret, { station, connId, notBefore, expires }) {
  const payload = [station, connId, notBefore, expires].join('|');
  return payload + '|' + hmac(secret, payload);
}

export function verifyConnection(secret, token, station, t) {
  if (typeof token !== 'string') return false;
  const parts = token.split('|');
  if (parts.length !== 5) return false;
  const [st, connId, notBefore, expires, sig] = parts;
  if (st !== station) return false;
  const expected = hmac(secret, [st, connId, notBefore, expires].join('|'));
  if (!safeEqual(sig, expected)) return false;
  return Number(notBefore) <= t && t < Number(expires);
}

// 报文签名：站点对（站点、报文号、类别、内容指纹、单位、截止）签名
export function messageSignature(stationKey, msg) {
  return hmac(stationKey, [msg.station, msg.id, msg.class, msg.digest, msg.units, msg.deadline].join('|'));
}

// 生成引擎用的 verify(msg, entryId, t)：连接身份与报文身份都验证
export function makeVerifier({ secret, stationKeys }) {
  return (msg, entryId, t) => {
    if (!verifyConnection(secret, msg.connToken, msg.station, t)) return false;
    const key = stationKeys[msg.station];
    if (!key || typeof msg.signature !== 'string') return false;
    return safeEqual(msg.signature, messageSignature(key, msg));
  };
}
