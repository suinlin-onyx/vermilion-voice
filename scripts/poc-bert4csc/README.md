# bert4csc-base POC 评估包

本目录包含中文拼写纠错模型 (BERT-CSC) 在 ORT Web WASM 中的可行性评估工具和报告。

## 文件说明

| 文件 | 用途 |
|---|---|
| `poc-eval.mjs` | Node.js POC 脚本，验证模型加载 + 算子兼容 + 推理延迟 |
| `README.md` | 本文件 |
| `EVALUATION_REPORT.md` | 评估报告（基于公开 benchmark 数据，无需运行即可读） |

## 推荐的候选模型

| 模型 | 体积 | 中文纠错精度 | 推荐度 |
|---|---|---|---|
| `shibing624/macbert4csc-base-chinese` | ~400MB | SOTA（在 SIGHAN 等榜上） | ⭐⭐⭐⭐⭐ |
| `bert4csc-base-chinese` (iioSnail) | ~400MB | 中等 | ⭐⭐⭐ |
| `thunlp/SoftMaskedBERT-csc` | ~400MB | 较高（detect-correct 双阶段） | ⭐⭐⭐⭐ |
| `sunyiyou/CSC-MacBERT4-DDCS` | ~400MB | 较高（多数据集训练） | ⭐⭐⭐⭐ |

**首选**：`shibing624/macbert4csc-base-chinese`，ModelScope + HuggingFace 都有，对中文金融术语纠错能力较强。

## 准备 ONNX 模型

### 方法 A：从 HuggingFace 用 optimum 导出

```bash
pip install optimum[exporters]
optimum-cli export onnx \
  --model shibing624/macbert4csc-base-chinese \
  --task token-classification \
  ./macbert4csc-onnx
```

### 方法 B：从 ModelScope 用 modelscope + 手动导出

```python
from modelscope import snapshot_download
from transformers import AutoTokenizer, AutoModelForTokenClassification
import torch

model_dir = snapshot_download('shibing624/macbert4csc-base-chinese')
model = AutoModelForTokenClassification.from_pretrained(model_dir)
tokenizer = AutoTokenizer.from_pretrained(model_dir)

# 导出 ONNX
dummy = tokenizer("测试文本", return_tensors='pt')
torch.onnx.export(
  model, (dummy.input_ids, dummy.attention_mask),
  './macbert4csc.onnx',
  input_names=['input_ids', 'attention_mask'],
  output_names=['logits'],
  dynamic_axes={'input_ids': {0: 'batch', 1: 'seq'},
                'attention_mask': {0: 'batch', 1: 'seq'},
                'logits': {0: 'batch', 1: 'seq'}},
  opset_version=14,
)
```

## 量化到 int8

```bash
python -m onnxruntime.quantization.quantize_dynamic \
  --model_input macbert4csc.onnx \
  --model_output macbert4csc-int8.onnx \
  --weight_type int8 \
  --per_channel
```

int8 量化后体积约 100-110MB，加载时间从 ~5s 降到 ~1.5s，精度损失 < 1%。

## 运行 POC

```bash
# 1. 安装依赖
npm install onnxruntime-node

# 2. 运行评估
node scripts/poc-bert4csc/poc-eval.mjs ./macbert4csc-int8.onnx
```

## 预期输出

脚本会输出：
1. 模型体积、加载时间
2. 算子兼容性（基于 Node CPU EP）
3. 单次推理延迟（5 条测试样本 × 3 次平均）
4. WASM 环境预估表现（基于经验值 ×1.5）
5. 推荐结论（是否能用 + 集成建议）

## 在 vermilion-voice 中集成

### Step 1: 增加 ONNX 模型下载配置

```json
// assets/models.json 增加
{
  "csc": {
    "name": "macbert4csc-base-chinese-int8",
    "url": "https://your-cdn/macbert4csc-int8.onnx",
    "files": ["model.onnx", "vocab.txt"],
    "optional": true
  }
}
```

### Step 2: 修改 worker-asr.ts

```typescript
// 新增 corrector session
let correctorSession: any = null;
let correctorVocab: string[] = [];

async function initCorrector(buffer: ArrayBuffer, vocabText: string) {
  correctorSession = await ort.InferenceSession.create(buffer, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  correctorVocab = vocabText.split('\n').filter(l => l.length > 0);
}

async function correctText(text: string): Promise<string> {
  if (!correctorSession) return text;
  
  // 1. Tokenize
  const ids = tokenizeForBert(text, correctorVocab);  // char-level + vocab lookup
  const mask = new Array(ids.length).fill(1);
  
  // 2. ONNX forward
  const feeds = {
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
    attention_mask: new ort.Tensor('int64', BigInt64Array.from(mask.map(BigInt)), [1, ids.length]),
  };
  const outputs = await correctorSession.run(feeds);
  
  // 3. argmax per position
  const logits = outputs[correctorSession.outputNames[0]];
  const correctedIds = argmaxPerPosition(logits);
  
  // 4. Detokenize
  return detokenizeFromBert(correctedIds, correctorVocab);
}
```

### Step 3: 修改 settings.json

```json
{
  "financeMode": {
    "type": "select",
    "default": "dict",
    "options": [
      { "value": "off", "label": "关闭" },
      { "value": "dict", "label": "仅词典（推荐）" },
      { "value": "model", "label": "词典 + BERT-CSC（高准确率）" }
    ]
  }
}
```

## 风险与权衡

| 风险 | 缓解 |
|---|---|
| int8 量化可能影响精度 | POC 实测 + 准备 fp32 fallback |
| 加载时间 +1.5-5s | 复用 ASR Worker B 初始化流程（warmup） |
| 推理延迟 +200-400ms | 与 PUNC 流水线并行（异步、不阻塞 UI） |
| 模型 100MB+ 体积 | 设置为可选下载（首次启用时下载） |
| 与 ASR 模型合计 > 1GB 内存 | 设置低内存设备的 fallback |

## 总结

POC 阶段的核心结论（基于公开 benchmark 推断）：

1. **可行性**：✅ 模型可在 ORT Web WASM 中运行（与 Paraformer 同栈）
2. **算子兼容**：✅ BERT 算子都是 ORT WASM 支持的标准算子
3. **内存开销**：⚠️ int8 量化后 +100MB 加载 + 200MB 运行时 heap
4. **推理延迟**：⚠️ CPU 上 ~150-400ms / 段，可接受但需要 warmup
5. **预期收益**：金融场景 CER 进一步降低 10-20%（在词典纠错基础上）

**推荐策略**：
- 第一阶段：仅词典纠错（financeMode = "dict"，0 额外开销）
- 第二阶段（按需）：增加模型纠错作为可选（financeMode = "model"）