// 尺码选择器组件：支持 alpha(码数) 和 number(长度) 两种模式
const ALPHA_SIZES = ['5XS', '4XS', '3XS', '2XS', 'XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];

Component({
  properties: {
    type: {
      type: String,
      value: 'alpha' // 'alpha' 码数模式 | 'number' 长度模式
    },
    defaultCenter: {
      type: String,
      value: '' // 默认锚点，不传则自动取中间值
    },
    selected: {
      type: Array,
      value: [] // 已选尺码列表（受控）
    },
    numberStep: {
      type: Number,
      value: 5
    },
    numberMin: {
      type: Number,
      value: 100
    },
    numberMax: {
      type: Number,
      value: 250
    }
  },

  data: {
    allSizes: [],
    currentIndex: 0,
    displaySizes: [] // 滑动窗口内显示的尺码
  },

  observers: {
    'type, defaultCenter, numberStep, numberMin, numberMax': function () {
      this.initSizes();
    }
  },

  lifetimes: {
    attached() {
      this.initSizes();
    }
  },

  methods: {
    initSizes() {
      const { type, defaultCenter, numberStep, numberMin, numberMax } = this.properties;
      let all;
      if (type === 'alpha') {
        all = [...ALPHA_SIZES];
      } else {
        all = [];
        for (let i = numberMin; i <= numberMax; i += numberStep) {
          all.push(String(i));
        }
      }
      // 确定默认锚点索引
      let centerIdx = Math.floor(all.length / 2);
      if (defaultCenter) {
        const idx = all.indexOf(String(defaultCenter));
        if (idx >= 0) centerIdx = idx;
      }
      this.setData({ allSizes: all, currentIndex: centerIdx });
      this.updateDisplayWindow();
    },

    updateDisplayWindow() {
      const { allSizes, currentIndex } = this.data;
      const start = Math.max(0, currentIndex - 2);
      const end = Math.min(allSizes.length, currentIndex + 3);
      this.setData({ displaySizes: allSizes.slice(start, end) });
    },

    // 点击某个尺码 → 设为当前并加入已选
    onTapSize(e) {
      const size = e.currentTarget.dataset.size;
      const idx = this.data.allSizes.indexOf(size);
      if (idx < 0) return;
      this.setData({ currentIndex: idx });
      this.updateDisplayWindow();
      this.addSelected(size);
    },

    addSelected(size) {
      const selected = this.properties.selected || [];
      if (selected.includes(size)) return;
      const next = [...selected, size];
      this.triggerEvent('change', { selected: next });
      this.triggerEvent('select', { size });
    },

    onRemove(e) {
      const size = e.currentTarget.dataset.size;
      const selected = this.properties.selected || [];
      const next = selected.filter(s => s !== size);
      this.triggerEvent('change', { selected: next });
      this.triggerEvent('remove', { size });
    },

    // 左移/右移按钮（辅助滑动）
    onPrev() {
      if (this.data.currentIndex > 0) {
        this.setData({ currentIndex: this.data.currentIndex - 1 });
        this.updateDisplayWindow();
      }
    },
    onNext() {
      if (this.data.currentIndex < this.data.allSizes.length - 1) {
        this.setData({ currentIndex: this.data.currentIndex + 1 });
        this.updateDisplayWindow();
      }
    },

    // 把当前尺码加入已选
    onAddCurrent() {
      const size = this.data.allSizes[this.data.currentIndex];
      if (size) this.addSelected(size);
    }
  }
});
