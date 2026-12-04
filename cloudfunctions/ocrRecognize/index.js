// 云函数 ocrRecognize：微信通用印刷体 OCR（免费额度内）
// v2 改动（对老版本客户端完全兼容：入参出参不变，仅内部更稳）：
//   1. 方式1（fileID）失败 **或返回空文本** 时，自动换方式2（临时链接）再试一次
//   2. openapi 错误映射为友好中文提示
//   3. 失败原因 console 记录：云开发控制台 → 云函数 → 日志，可远程排查线上问题
//   4. 内置远程止血开关 ROTATE_ENABLED，客户端拍照方向矫正据此启停
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

// ★ 远程止血开关：若线上反馈"矫正后识别异常"，把此值改为 false 并在开发者工具
//   重新上传部署本云函数（无需发小程序版本），客户端会自动跳过方向矫正、行为回到旧版
const ROTATE_ENABLED = true

function msg(e) {
  return String((e && (e.errMsg || e.message)) || e || '').slice(0, 300)
}

// 深度判断 OCR 返回里是否真的有文字：兼容 items / TextDetections / words 等形态。
// 忽略 errcode/errMsg 等系统字段，纯数字/空串不算文字（防止"成功但空结果"被当成功放行）
const IGNORE_KEYS = { errcode: 1, errmsg: 1, errMsg: 1, request_id: 1, requestId: 1, img_size: 1 }
function hasText(value) {
  if (value == null) return false
  if (Array.isArray(value)) {
    return value.some(v => hasText(v))
  }
  if (typeof value === 'object') {
    return Object.keys(value).some(k => !IGNORE_KEYS[k] && hasText(value[k]))
  }
  if (typeof value === 'string') {
    const s = value.trim()
    return s.length > 0 && /[0-9A-Za-z\u4e00-\u9fa5]/.test(s)
  }
  return false
}

// 常见 openapi 失败 → 用户能看懂的中文；返回空串表示没有把握，展示原始信息
function friendlyError(raw) {
  const s = String(raw || '')
  if (/size|尺寸|too large|too small|exceed|4096|1MB|文件大小|大小|长边/i.test(s)) {
    return '图片尺寸或大小超出识别限制，请重拍（离单据近一点）'
  }
  if (/format|格式|decode|invalid image|损坏/i.test(s)) {
    return '图片格式无法识别，请重新拍摄'
  }
  if (/quota|额度|limit|频率|freq|billing|欠费/i.test(s)) {
    return '今日识别次数已达上限，请明天再试'
  }
  if (/download|url|链接/i.test(s)) {
    return '图片读取失败，请重新拍照'
  }
  return ''
}

exports.main = async (event) => {
  const evt = event || {}

  // 客户端启动时读取止血开关（老客户端不传 getConfig，走下方原逻辑，互不影响）
  if (evt.getConfig) {
    return { success: true, config: { rotateEnabled: ROTATE_ENABLED } }
  }

  const fileID = String(evt.fileID || evt.fileId || '')
  if (!fileID) {
    return { success: false, error: '没收到fileID，收到内容：' + JSON.stringify(evt).slice(0, 200) }
  }
  // 仅接受云存储 fileID：防止任意字符串透传 OCR 接口空耗免费额度
  if (!fileID.startsWith('cloud://') || fileID.length > 512) {
    return { success: false, error: 'fileID 不合法（必须是 cloud:// 开头的云文件ID）' }
  }

  const attempts = []
  // 方式1：直接用云文件ID识别
  try {
    const result = await cloud.openapi.ocr.printedText({ imgFileID: fileID })
    if (hasText(result)) return { success: true, data: result }
    attempts.push('fileID方式：调用成功但未检出文字')
  } catch (e1) {
    attempts.push('fileID方式：' + msg(e1))
  }

  // 方式2：换成临时链接识别（方式1报错或空结果时；openapi 对 fileID 通道偶发不稳定）
  try {
    const tmp = await cloud.getTempFileURL({ fileList: [fileID] })
    const fileItem = tmp && tmp.fileList && tmp.fileList[0]
    const url = fileItem && fileItem.tempFileURL
    if (!url) throw new Error('拿不到临时链接')
    const result = await cloud.openapi.ocr.printedText({ imgUrl: url })
    if (hasText(result)) {
      if (attempts.length) console.warn('[ocrRecognize] 链接方式兜底成功', fileID.slice(0, 64), attempts.join(' | '))
      return { success: true, data: result }
    }
    attempts.push('链接方式：调用成功但未检出文字')
  } catch (e2) {
    attempts.push('链接方式：' + msg(e2))
  }

  // 全部失败：写远程可见日志（云开发控制台按时间即可查线上失败分布）
  console.error('[ocrRecognize] 识别失败', fileID.slice(0, 64), JSON.stringify(attempts))
  const friendly = friendlyError(attempts.join('；'))
  return {
    success: false,
    error: friendly || ('识别失败：' + attempts.join('；')),
    attempts
  }
}
