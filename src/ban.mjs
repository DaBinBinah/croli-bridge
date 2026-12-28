// 判断上游的拒绝是不是“整个账号被封禁”。
//
// 封禁和登录失效、单个模型不让用、IP 被防火墙拦截是四回事：只有封禁是换设备、
// 重新登录都没用的。所以这里宁可认不出来（用户会看到 Croli 的原话），
// 也不能把别的拒绝说成封号。

export const ACCOUNT_BANNED_MESSAGE =
  "这个 Croli 账号已被 Croli 封禁（User has been banned），插件无法解除。请联系 Croli 官方处理；换一个账号登录可以继续使用。";

// 主语必须是用户或账号，并且明确说“已经被封”。
const BANNED_EN =
  /\b(?:user|account)\b[^.;:!?"\n]{0,40}?\b(?:has been|have been|is|was|got)\s+(?:(?!not\b)\w+\s+){0,2}banned\b([^.;!?"\n]*)|\b(?:user|account)[\s_-]banned\b([^.;!?"\n]*)/i;
const BANNED_ZH =
  /(?:用户|账号|帐号|账户|帐户)(?:(?!未|没有|模型)[^。；;，,！!"\n]){0,20}(?:封禁|封号|停用)([^。；;，,！!"\n]*)/;

// “banned from using this model” 只是这个模型或套餐不让用，账号本身没事。
const SCOPED_EN =
  /^\s+(?:from\b(?!.*\b(?:croli|platform|service|site|system)\b)|(?:for|on|in)\s+(?:this|that|the)\s+(?:model|endpoint|tier|plan|group|channel)\b)/i;

function plainText(body) {
  const raw = String(body ?? "");
  try {
    // 中文可能是 \uXXXX 转义的，过一遍 JSON 还原成原文。
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return raw;
  }
}

export function isAccountBanned(status, body) {
  const code = Number(status);
  if (code !== 401 && code !== 403) return false;
  const text = plainText(body);
  const english = BANNED_EN.exec(text);
  if (english && !SCOPED_EN.test(english[1] ?? english[2] ?? "")) return true;
  const chinese = BANNED_ZH.exec(text);
  return Boolean(chinese) && !chinese[1].includes("模型");
}
