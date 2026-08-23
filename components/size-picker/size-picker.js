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
    currentIndex: 0
  },

  observers: {
    // 五个属性任一“真正变化”才重建尺码表；父组件重设同值时不应重置用户当前锚点
    'type, defaultCenter, numberStep, numberMin, numberMax': function (type, defaultCenter, numberStep, numberMin, numberMax) {
      const key = [type, defaultCenter, numberStep, numberMin, numberMax].join('|');
      if (key === this._lastInitKey) return;
      this._lastInitKey = key;
      this.initSizes();
    },
    // 受控属性同步到内部副本：快速连点两个尺码时，第二次点击基于本地副本计算，
    // 不会因父组件 setData 尚未回写而丢失第一次选择
    selected(v) {
      this._selectedCache = Array.isArray(v) ? [...v] : [];
    }
  },

  lifetimes: {
    attached() {
      this._selectedCache = Array.isArray(this.properties.selected) ? [...this.properties.selected] : [];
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
        // 防护：numberStep 为 0/负数/NaN 时 for 循环永不前进会冻结小程序；
        // numberMin >= numberMax 时尺码表为空
        const step = Math.abs(Number(numberStep)) || 5;
        let min = Number(numberMin);
        let max = Number(numberMax);
        if (!Number.isFinite(min)) min = 100;
        if (!Number.isFinite(max)) max = 250;
        all = [];
        if (min < max) {
          for (let i = min; i <= max; i += step) {
            all.push(String(i));
          }
        }
      }
      // 确定默认锚点索引
      let centerIdx = Math.floor(all.length / 2);
      if (defaultCenter) {
        const idx = all.indexOf(String(defaultCenter));
        if (idx >= 0) centerIdx = idx;
      }
      this.setData({ allSizes: all, currentIndex: centerIdx });
    },

    // 点击某个尺码 → 设为当前并加入已选
    onTapSize(e) {
      const size = e.currentTarget.dataset.size;
      const idx = this.data.allSizes.indexOf(size);
      if (idx < 0) return;
      this.setData({ currentIndex: idx });
      this.addSelected(size);
    },

    addSelected(size) {
      const selected = this._selectedCache || [];
      if (selected.includes(size)) return;
      const next = [...selected, size];
      this._selectedCache = next;
      this.triggerEvent('change', { selected: next });
    },

    onRemove(e) {
      const size = e.currentTarget.dataset.size;
      const selected = this._selectedCache || [];
      const next = selected.filter(s => s !== size);
      this._selectedCache = next;
      this.triggerEvent('change', { selected: next });
    },

    // 左移/右移按钮（辅助滑动）
    onPrev() {
      if (this.data.currentIndex > 0) {
        this.setData({ currentIndex: this.data.currentIndex - 1 });
      }
    },
    onNext() {
      if (this.data.currentIndex < this.data.allSizes.length - 1) {
        this.setData({ currentIndex: this.data.currentIndex + 1 });
      }
    },

    // 把当前尺码加入已选
    onAddCurrent() {
      const size = this.data.allSizes[this.data.currentIndex];
      if (size) this.addSelected(size);
    }
  }
});
