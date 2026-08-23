// 订单编辑页面优化 - 使用新的数据库工具类
const dbUtils = require('../数据库工具类');

Page({
  data: {
    formData: {
      companyId: '',
      styleNumber: '',
      totalQuantity: 0,
      deliveryDate: '',
      customerName: '',
      customerPhone: '',
      customerAddress: '',
      notes: '',
      isUrgent: false,
      items: []
    },
    companies: [],
    loading: false,
    saving: false,
    error: '',
    touchedFields: new Set()
  },

  onLoad(options) {
    this.id = options.id;
    this.loadInitialData();
  },

  async loadInitialData() {
    this.setData({ loading: true });

    try {
      // 加载缓存的公司数据
      const cachedCompanies = dbUtils.getCachedData('companies', 5 * 60 * 1000);

      if (this.id) {
        // 编辑模式 - 加载订单数据
        const order = await wx.cloud.database().collection('production_orders').doc(this.id).get();
        this.setData({
          formData: {
            ...order.data,
            isUrgent: !!order.data.isUrgent
          },
          touchedFields: new Set(Object.keys(order.data))
        });
      }

      // 加载公司列表
      const companies = cachedCompanies || await dbUtils.getAll(wx.cloud.database().collection('companies'));
      this.setData({ companies });

      // 缓存公司数据
      if (!cachedCompanies) {
        dbUtils.setCachedData('companies', companies.data || companies);
      }

    } catch (error) {
      console.error('加载初始数据失败:', error);
      this.setData({
        error: '加载数据失败: ' + dbUtils.errorMessage(error)
      });
    } finally {
      this.setData({ loading: false });
    }
  },

  // 输入处理
  handleInput(e) {
    const field = e.currentTarget.dataset.field;
    const value = e.detail.value;
    const { formData } = this.data;

    this.setData({
      formData: {
        ...formData,
        [field]: value
      },
      touchedFields: new Set(this.data.touchedFields).add(field)
    });
  },

  // 数量输入处理
  handleQuantityInput(e) {
    const index = parseInt(e.currentTarget.dataset.index);
    const value = e.detail.value;
    const { formData } = this.data;

    if (!formData.items) formData.items = [];

    // 转换为数字
    const numValue = parseInt(value) || 0;

    formData.items[index] = {
      ...formData.items[index],
      quantity: numValue
    };

    this.setData({
      formData,
      touchedFields: new Set(this.data.touchedFields).add('items')
    });
  },

  // 添加新行
  addItem() {
    const { formData } = this.data;

    if (!formData.items) formData.items = [];

    formData.items.push({
      garment: '',
      color: '',
      quantity: 0
    });

    this.setData({
      formData,
      touchedFields: new Set(this.data.touchedFields).add('items')
    });
  },

  // 删除行
  deleteItem(e) {
    const index = parseInt(e.currentTarget.dataset.index);
    const { formData } = this.data;

    if (!formData.items) return;

    formData.items.splice(index, 1);
    this.setData({
      formData,
      touchedFields: new Set(this.data.touchedFields).add('items')
    });
  },

  // 检查表单验证
  validateForm() {
    const { formData } = this.data;
    const errors = [];

    if (!formData.companyId) {
      errors.push('请选择公司');
    }

    if (!formData.styleNumber) {
      errors.push('请填写款式编号');
    }

    if (!formData.totalQuantity || formData.totalQuantity <= 0) {
      errors.push('请填写有效的总数量');
    }

    if (formData.items && formData.items.length > 0) {
      const itemsTotal = formData.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
      if (itemsTotal !== formData.totalQuantity) {
        errors.push('订单明细数量之和必须等于总数量');
      }
    }

    return errors;
  },

  // 保存订单
  async saveOrder() {
    const errors = this.validateForm();

    if (errors.length > 0) {
      wx.showModal({
        title: '表单验证失败',
        content: errors.join('\n'),
        showCancel: false
      });
      return;
    }

    this.setData({ saving: true });

    try {
      const { formData } = this.data;
      const orderData = {
        ...formData,
        updateTime: wx.cloud.database().serverDate(),
        _version: formData._version ? formData._version + 1 : 1
      };

      // 移除 _id 编辑字段
      if (orderData._id) {
        delete orderData._id;
      }

      if (this.id) {
        // 更新现有订单
        const result = await dbUtils.updateDocumentWithLock('production_orders', this.id, orderData);

        if (!result) {
          wx.showModal({
            title: '保存失败',
            content: '数据已被其他用户修改，请刷新后重试',
            showCancel: false
          });
          return;
        }

        // 清除缓存
        dbUtils.clearCache(`order_${this.id}`);
      } else {
        // 创建新订单
        const result = await dbUtils.saveDataSafely('production_orders', orderData);

        if (!result) {
          wx.showModal({
            title: '保存失败',
            content: '保存订单失败，请重试',
            showCancel: false
          });
          return;
        }

        // 保存成功，跳转到详情页
        this.id = result._id;
      }

      wx.showToast({
        title: this.id ? '保存成功' : '创建成功',
        icon: 'success'
      });

      // 延迟跳转，让用户看到成功提示
      setTimeout(() => {
        wx.navigateBack();
      }, 1000);

    } catch (error) {
      console.error('保存订单失败:', error);
      wx.showModal({
        title: '保存失败',
        content: dbUtils.errorMessage(error),
        showCancel: false
      });
    } finally {
      this.setData({ saving: false });
    }
  },

  // 取消编辑
  cancel() {
    wx.navigateBack();
  },

  // 格式化日期
  formatDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (isNaN(date.getTime())) return '';

    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');

    return `${year}-${month}-${day}`;
  }
});