# 04 · 3D 渲染与动作编辑器 (`src/scenes/` & `motion-studio/`)

## 1. 3D 角色与程序化场景 (`src/`)

### 1.1 VRM 角色标准 (`@pixiv/three-vrm`)
本项目使用二次元 3D 通用的 **VRM**（基于 glTF/GLB 扩展）标准：
- **Humanoid 骨骼**：统一了头、颈、脊柱、左右臂、手腕的骨骼命名，因此同一套动作可以套用到不同服装的模型上。
- **BlendShape（表情混合）**：控制眨眼（`blink`）、张嘴口型（`aa/ih/ou/ee/oh`，配合语音播放实时驱动）、开心/生气等情绪。
- **SpringBone（物理骨骼）**：自动模拟头发、裙摆、丝带在角色转身或移动时的物理惯性晃动。
- **8 权重蒙皮兼容 (`src/ui/eight-weight-skinning.mjs`)**：普通 3D 引擎默认每个顶点最多受 4 根骨骼影响，复杂和服/裙子容易撕裂，这里专门做了 8 权重支持。

### 1.2 为什么场景大多是代码"画"出来的？(`src/scenes/`)
传统 3D 游戏需要加载几十 MB 的美术场景文件，而本项目在 `src/scenes/` 里大量使用 **Three.js 程序化建模 + 自定义着色器（Shader）** 来构建教室、樱花溪流、京都寺庙、书店等场景：
- 体积极小（几十 KB 的 JS 代码就能生成整个教室桌椅、黑板、窗户光影）。
- 支持动态昼夜切换（`day-sky.mjs` / `night-sky.mjs`）、积云（`cumulus-sky.mjs`）和穿过树叶的丁达尔光柱（`sun-shafts.mjs`）。

---

## 2. 独立动作编辑器 (`motion-studio/`)

`motion-studio/` 是一个可以独立运行的 3D 动作制作软件，用来给角色制作动作并导出为 `.glb` 给主程序使用。

### 2.1 核心算法：解析法 2-Bone IK (`motion-studio/src/ik.ts`)
在 3D 动画里，**FK（正向运动学）** 是你旋转肩膀、再旋转手肘，才能让手到达某个位置，非常麻烦；**IK（逆向运动学）** 则是你直接把"手腕"拖到目标点，程序自动反推出肩膀和手肘该转多少度。

`solveTwoBone(root, mid, end, target)` 用**初等几何（余弦定理）**直接算出解析解，采用几何方法求解；实际效果仍依赖骨骼绑定、约束和目标位置：
1. **量长度**：算出大臂长度 $a$ 和小臂长度 $b$，并把目标距离 $d$ 限制在 $[|a-b|, a+b]$ 之间（手臂再长也够不到更远的地方，防止数学报错）。
2. **定弯曲平面**：保留手肘原本朝向的弯曲方向（比如手肘是往外拐而不是往里折），避免关节突然翻转。
3. **余弦定理算肘部位置**：
   - $\text{along} = \frac{a^2 - b^2 + d^2}{2d}$（肘部在"肩→目标"连线上的投影距离）
   - $\text{lift} = \sqrt{a^2 - \text{along}^2}$（肘部垂直抬起的高度）
4. **转回局部坐标系**：算出世界空间的旋转四元数后，乘以父骨骼世界旋转的逆矩阵，转换成相对父骨骼的局部旋转角度应用上去。

### 2.2 动作混合与导出
- `motion-studio/src/joint-limits.ts`：给每个关节加上人类生理角度限制（比如膝盖不能向前弯曲）。
- `timeline.ts` & `transition.ts`：时间轴关键帧与动作切换时的平滑插值过渡。
- `retarget.ts`：动作重定向（把身高 1.6m 模型的动作适配到 1.5m 的模型上）。
- `motion-studio/src/export-glb.ts`：把编排好的关键帧烘焙（Bake）成标准 `.glb` 动画文件。

## 3. 跟着数据走：时间线到导出

1. 在 `motion-studio/src/motion/timeline.ts` 中从 `createProject()`、`createTrack()`、`createClip()` 理解工程、轨道和动作片段的关系；`evaluateProject()` 在指定时间计算合成姿态。
2. `motion/retarget.ts` 的 `retargetModulePose()` 根据目标参考信息调整姿态；它不是对任意模型保证兼容，先检查骨骼和通道绑定。
3. `motion-studio/src/export-glb.ts` 的 `exportMotionGlb()` 校验工程与模型绑定，`bake()` 按项目 FPS 采样并生成动画轨道。空时间线、不可用通道、超过 36,000 帧或 1,200 万采样值都会报错。VRM 直接导出 GLB 被拒绝，提示保留原 VRM 并导出动作 JSON。
4. `solveTwoBone()` 对无效骨骼链、过短骨段返回 `false`，对完全伸直的链选择备用弯曲平面；目标距离会加减一个极小量限制，避免几何奇点。调用者仍需验证关节约束和视觉效果。

**动手练习**：在编辑器制作一个短片段，对照时间线函数找出当前时间如何得到姿态；导出后在目标模型实际播放，分别检查表情与骨骼。仅窗口能打开或导出成功不能证明不同模型都兼容。测试入口见 `motion-studio/package.json` 的 `test`、`test:browser` 和 `test:desktop`。
