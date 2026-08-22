Page({
  data: {
    fileID: '',
    imageUrl: '',
    localPath: '',
    blocks: [],
    tagCount: { company: 0, style: 0, quantity: 0, price: 0 }
  },

  onLoad(options) {
    const fileID = decodeURIComponent(options.fileID || '');
    const localPath = decodeURIComponent(options.localPath || '');
    this.setData({ fileID, localPath });

    if (localPath) {
      this.setData({ imageUrl: localPath });
      this.runOcr();
    } else if (fileID) {
      this.prepareImage();
    }
  },

  onPullDownRefresh() {
    // 下拉 = 对当前图片重新识别
    const task = this.data.localPath ? this.runOcr() : Promise.resolve();
    task.finally(() => wx.stopPullDownRefresh());
  },

  async prepareImage() {
    try {
      wx.showLoading({ title: '下载图片...' });
      const temp = await wx.cloud.getTempFileURL({ fileList: [this.data.fileID] });
      const fileItem = temp && temp.fileList && temp.fileList[0];
      const cloudUrl = fileItem && fileItem.tempFileURL;
      if (!cloudUrl) throw new Error('获取云图片链接失败');

      const download = await wx.downloadFile({ url: cloudUrl });
      if (download.statusCode !== 200) throw new Error('下载图片失败，状态码：' + download.statusCode);

      this.setData({ localPath: download.tempFilePath, imageUrl: download.tempFilePath });
      await this.runOcr();
    } catch (e) {
      console.error('准备图片失败:', JSON.stringify(e));
      this.showError('图片准备失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  async runOcr() {
    try {
      wx.showLoading({ title: 'AI 识别中...' });

      let fileID = this.data.fileID;
      if (!fileID && this.data.localPath) {
        const upload = await wx.cloud.uploadFile({
          cloudPath: `orders/${Date.now()}-ocr.jpg`,
          filePath: this.data.localPath
        });
        fileID = upload.fileID;
        this.setData({ fileID });
      }
      if (!fileID) throw new Error('无法获取图片 fileID');

      const res = await wx.cloud.callFunction({ name: 'ocrRecognize', data: { fileID } });

      const result = res.result || {};
      if (!result.success) throw new Error(result.error || '识别失败');

      const data = result.data || {};

      let imageWidth = data.img_size && (data.img_size.w || data.img_size.W);
      let imageHeight = data.img_size && (data.img_size.h || data.img_size.H);
      if (!imageWidth || !imageHeight) {
        try {
          const info = await wx.getImageInfo({ src: this.data.localPath });
          imageWidth = info.width;
          imageHeight = info.height;
        } catch (e) {}
      }
      if (!imageWidth || !imageHeight) { imageWidth = 1; imageHeight = 1; }

      let blocks = normalizeBlocks(data, imageWidth, imageHeight);
      if (!blocks.length) throw new Error('未识别到文字，请拍清晰一点');
      blocks = this.sortReadingOrder(blocks);

      this.setData({ blocks });
      this.refreshCounts();
    } catch (e) {
      console.error('OCR 异常:', JSON.stringify(e));
      this.showError('图片识别失败', e);
    } finally {
      wx.hideLoading();
    }
  },

  // 按阅读顺序排序（从上到下，同行从左到右）
  sortReadingOrder(blocks) {
    return blocks.slice().sort((a, b) => {
      const aBottom = a.top + a.height;
      const bBottom = b.top + b.height;
      const overlapY = Math.min(aBottom, bBottom) - Math.max(a.top, b.top);
      const minHeight = Math.min(a.height, b.height);
      if (minHeight > 0 && overlapY > minHeight * 0.5) {
        return a.left - b.left;
      }
      return a.top - b.top;
    });
  },

  tagBlock(e) {
    const id = e.currentTarget.dataset.id;
    const options = ['标记为【公司名】', '标记为【款号】', '标记为【总件数】', '标记为【公司单价】', '忽略'];
    wx.showActionSheet({
      itemList: options,
      success: r => {
        const tags = ['company', 'style', 'quantity', 'price', 'ignore'];
        const labels = ['公司名', '款号', '总件数', '公司单价', ''];
        const blocks = this.data.blocks.map(x =>
          x.id === id ? { ...x, tag: tags[r.tapIndex], tagLabel: labels[r.tapIndex] } : x
        );
        this.setData({ blocks }, () => this.refreshCounts());
      }
    });
  },

  refreshCounts() {
    const count = { company: 0, style: 0, quantity: 0, price: 0 };
    this.data.blocks.forEach(x => {
      if (count[x.tag] !== undefined) count[x.tag]++;
    });
    this.setData({ tagCount: count });
  },

  async retake() {
    try {
      const r = await wx.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['camera', 'album'] });
      const localPath = r.tempFilePaths[0];
      this.setData({
        localPath,
        imageUrl: localPath,
        blocks: [],
        tagCount: { company: 0, style: 0, quantity: 0, price: 0 }
      });

      try {
        const upload = await wx.cloud.uploadFile({
          cloudPath: `orders/${Date.now()}-ocr.jpg`,
          filePath: localPath
        });
        this.setData({ fileID: upload.fileID });
      } catch (uploadErr) {
        console.warn('上传云存储失败(不影响识别):', uploadErr);
        this.setData({ fileID: '' });
      }

      await this.runOcr();
    } catch (e) {
      if (e.errMsg && !e.errMsg.includes('cancel')) this.showError('操作失败', e);
    }
  },

  confirmExtract() {
    const values = {
      companyName: joinTag(this.data.blocks, 'company'),
      styleNumber: joinTag(this.data.blocks, 'style'),
      totalQuantity: numberTag(this.data.blocks, 'quantity'),
      companyUnitPrice: numberTag(this.data.blocks, 'price'),
      fileID: this.data.fileID
    };
    try {
      const channel = this.getOpenerEventChannel();
      if (channel && channel.emit) channel.emit('ocrResult', values);
    } catch (e) {
      console.warn('回传数据失败:', e);
    }
    wx.navigateBack();
  },

  showError(title, error) {
    console.error(title, JSON.stringify(error));
    wx.showModal({
      title,
      content: String((error && (error.errMsg || error.message)) || '未知错误').slice(0, 300),
      showCancel: false
    });
  }
});

function joinTag(blocks, tag) {
  return blocks.filter(x => x.tag === tag).map(x => x.text).join('');
}

function numberTag(blocks, tag) {
  const text = joinTag(blocks, tag);
  const match = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return match ? match[0] : '';
}

function normalizeBlocks(data, imageWidth, imageHeight) {
  let parsed = data;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (e) { parsed = {}; }
  }
  parsed = parsed || {};

  const items = Array.isArray(parsed.items) ? parsed.items : findArray(parsed);

  const blocks = [];
  items.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const text = String(item.text || item.DetectedText || item.words || item.content || item.word || '').trim();
    if (!text) return;

    const box = getBox(item);
    const left = box ? box.left : 0;
    const top = box ? box.top : 0;
    const width = box ? box.width : 0;
    const height = box ? box.height : 0;

    blocks.push({
      id: 'block-' + index,
      text,
      rawW: width,
      rawH: height,
      left: clamp(left / imageWidth * 100),
      top: clamp(top / imageHeight * 100),
      width: Math.max(8, clamp(width / imageWidth * 100)),
      height: Math.max(4, clamp(height / imageHeight * 100)),
      tag: 'ignore',
      tagLabel: ''
    });
  });

  // 兜底：坐标实在读不到时排成两列，保证能点
  const hasGeometry = blocks.some(b => b.rawW > 2 || b.rawH > 2);
  if (!hasGeometry && blocks.length) {
    blocks.forEach((b, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      b.left = 2 + col * 50;
      b.top = Math.min(2 + row * 7, 90);
      b.width = 46;
      b.height = 6;
    });
  }
  return blocks;
}

// 万能坐标解析：x/y/w/h、polygon、points、[[x,y],...]、xmin/ymax 等全兼容
function getBox(item) {
  const num = (...keys) => {
    for (const k of keys) {
      if (item[k] !== undefined && item[k] !== null && item[k] !== '') {
        const n = Number(item[k]);
        if (isFinite(n)) return n;
      }
    }
    return undefined;
  };

  const x = num('x', 'X', 'left', 'Left');
  const y = num('y', 'Y', 'top', 'Top');
  const w = num('w', 'W', 'width', 'Width');
  const h = num('h', 'H', 'height', 'Height');
  if (x !== undefined && y !== undefined && w !== undefined && h !== undefined && (w > 0 || h > 0)) {
    return { left: x, top: y, width: w, height: h };
  }

  const xmin = num('xmin', 'x_min');
  const ymin = num('ymin', 'y_min');
  const xmax = num('xmax', 'x_max');
  const ymax = num('y_max', 'ymax');
  if (xmin !== undefined && ymin !== undefined && xmax !== undefined && ymax !== undefined) {
    return { left: xmin, top: ymin, width: xmax - xmin, height: ymax - ymin };
  }

  const pts = collectPoints(item);
  if (pts.length >= 2) {
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    const left = Math.min.apply(null, xs);
    const top = Math.min.apply(null, ys);
    return { left, top, width: Math.max.apply(null, xs) - left, height: Math.max.apply(null, ys) - top };
  }
  return null;
}

function collectPoints(value) {
  const pts = [];
  const isNum = v => typeof v === 'number' ? isFinite(v) : (typeof v === 'string' && v !== '' && isFinite(Number(v)));
  const walk = (v, depth) => {
    if (v == null || depth > 5) return;
    if (Array.isArray(v)) {
      if (v.length === 2 && v.every(isNum)) { pts.push({ x: Number(v[0]), y: Number(v[1]) }); return; }
      v.forEach(c => walk(c, depth + 1));
      return;
    }
    if (typeof v === 'object') {
      const px = v.x !== undefined ? v.x : v.X;
      const py = v.y !== undefined ? v.y : v.Y;
      if (px !== undefined && py !== undefined && isNum(px) && isNum(py)) { pts.push({ x: Number(px), y: Number(py) }); return; }
      Object.keys(v).forEach(k => walk(v[k], depth + 1));
    }
  };
  walk(value, 0);
  return pts;
}

function findArray(value) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    if (value.some(x => x && typeof x === 'object' && (x.text || x.words || x.content || x.word))) return value;
    for (const x of value) {
      const hit = findArray(x);
      if (hit.length) return hit;
    }
  } else {
    for (const key of Object.keys(value)) {
      const hit = findArray(value[key]);
      if (hit.length) return hit;
    }
  }
  return [];
}

function clamp(value) {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}