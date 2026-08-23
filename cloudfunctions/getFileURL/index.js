// 云函数：getFileURL
// 功能：将 cloud:// 开头的 fileID 转换为临时 HTTP 链接
// 解决免费版云存储"仅创建者可读写"权限下，非创建者无法查看图片的问题
// 云函数拥有管理员权限，可以访问所有云存储文件

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event) => {
  const fileList = event.fileList || []

  if (!Array.isArray(fileList) || fileList.length === 0) {
    return {
      success: false,
      error: 'fileList 为空或不是数组',
      fileList: []
    }
  }

  // 过滤掉非 cloud:// 开头的项（已经是 http 链接的不需要转换）
  const cloudFiles = fileList.filter(f => {
    const id = typeof f === 'string' ? f : (f.fileID || '')
    return id && id.startsWith('cloud://')
  })

  if (cloudFiles.length === 0) {
    return {
      success: true,
      message: '没有需要转换的 cloud:// 文件',
      fileList: fileList.map(f => ({
        fileID: typeof f === 'string' ? f : (f.fileID || ''),
        tempFileURL: typeof f === 'string' ? f : (f.tempFileURL || f.url || '')
      }))
    }
  }

  try {
    // getTempFileURL 单次最多 50 个文件，超出会被截断，这里按 50 分批请求后合并
    const BATCH = 50
    const urlMap = {}
    for (let i = 0; i < cloudFiles.length; i += BATCH) {
      const batch = cloudFiles.slice(i, i + BATCH)
      const result = await cloud.getTempFileURL({ fileList: batch })
      if (result.fileList && Array.isArray(result.fileList)) {
        result.fileList.forEach(item => {
          if (item.fileID && item.tempFileURL) {
            urlMap[item.fileID] = item.tempFileURL
          }
        })
      }
    }

    // 返回与输入顺序一致的结果，非 cloud:// 的项原样返回
    const outputList = fileList.map(f => {
      const id = typeof f === 'string' ? f : (f.fileID || '')
      return {
        fileID: id,
        tempFileURL: urlMap[id] || (typeof f === 'string' ? f : (f.tempFileURL || f.url || id))
      }
    })

    return {
      success: true,
      fileList: outputList,
      urlMap: urlMap
    }
  } catch (err) {
    console.error('[getFileURL] 获取临时链接失败:', err)
    return {
      success: false,
      error: err.errMsg || err.message || '获取临时链接失败',
      fileList: fileList.map(f => ({
        fileID: typeof f === 'string' ? f : (f.fileID || ''),
        tempFileURL: ''
      }))
    }
  }
}
