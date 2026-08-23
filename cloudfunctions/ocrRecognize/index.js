const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event) => {
  const evt = event || {}
  const fileID = String(evt.fileID || evt.fileId || '')
  if (!fileID) {
    return { success: false, error: '没收到fileID，收到内容：' + JSON.stringify(evt).slice(0, 200) }
  }
  // 仅接受云存储 fileID：防止任意字符串透传 OCR 接口空耗免费额度
  if (!fileID.startsWith('cloud://') || fileID.length > 512) {
    return { success: false, error: 'fileID 不合法（必须是 cloud:// 开头的云文件ID）' }
  }

  // 方式1：直接用云文件ID识别
  try {
    const result = await cloud.openapi.ocr.printedText({ imgFileID: fileID })
    return { success: true, data: result }
  } catch (e1) {
    // 方式2：换成临时链接识别
    try {
      const tmp = await cloud.getTempFileURL({ fileList: [fileID] })
      const fileItem = tmp && tmp.fileList && tmp.fileList[0]
      const url = fileItem && fileItem.tempFileURL
      if (!url) throw new Error('拿不到临时链接')
      const result = await cloud.openapi.ocr.printedText({ imgUrl: url })
      return { success: true, data: result }
    } catch (e2) {
      return {
        success: false,
        error: 'fileID方式：' + (e1.errMsg || e1.message || '') + '；链接方式：' + (e2.errMsg || e2.message || '')
      }
    }
  }
}