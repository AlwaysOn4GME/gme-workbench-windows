---
name: test-generation
description: C/C++ GoogleTest 测试生成工作流（对齐 gme-test-agent 与 GME/ACIS 差分及单元测试规范）。当用户要求为 C/C++ 函数、类或模块生成 GoogleTest 单元测试或 GME/ACIS 兼容性测试、补充九类覆盖维度（documented_contract、success_partitions、boundary_tolerance、invalid_error、state_sequence、output_invariants、resource_lifecycle、implementation_branches、numerical_robustness）或新增 TEST_F 用例时激活。
---

# C/C++ GoogleTest 测试生成（对齐 `gme-test-agent`）

本技能对齐 `gme-test-agent` 的四阶段测试分析与生成工作流（已有覆盖盘点、接口契约与九类覆盖维度审查、候选缺口规划、只读锚点插入与语法/构建验证），并在 DSH 中通过 `agent-test-generation` 插件完成安全暂存、Diff 预览与落盘。

## 标准工作流

1. **检查被测目标与已有测试覆盖（`test_inspect`）**：
   - 先调用 `test_inspect({ path, test_path })` 列出源码/头文件中的可测函数、推荐测试文件路径、非参数化 Fixture（`nonParameterizedFixtures`）、参数化 Fixture（`parameterizedFixtures`）以及已有测试中的 `UniqueSymbol` 覆盖情况。
   - 再对目标函数 ID 调用 `test_inspect({ path, target, test_path })`，获取完整函数源码、参数/返回值/异常事实、`if/switch/容差/空指针` 分支条件、`uniqueSymbol` 以及 GME/ACIS 对应入口。
2. **九类覆盖审查与候选缺口生成（`test_suggest`）**：
   - 调用 `test_suggest({ path, target, test_path })`，获取对齐 `gme-test-agent` 的：
     - **九类覆盖审查清单（`coverageChecklist`）**：
       1. `documented_contract`：每个参数、返回值、输出对象、所有权及文档约束
       2. `success_partitions`：正常输入等价类、枚举/布尔组合、正负零和主要对象状态
       3. `boundary_tolerance`：相等、近似相等、容差内外（如 `SPAresabs`）、空/单元素、最小最大边界
       4. `invalid_error`：公开 API 安全边界内的无效、空指针或冲突输入；比较双方 `outcome`、输出指针和状态
       5. `state_sequence`：初始化状态、重复调用、调用顺序、幂等性和可见副作用
       6. `output_invariants`：返回值、端点/导数、拓扑或其他公共输出不变量
       7. `resource_lifecycle`：所有权、空输出、清理（`SetUp`/`TearDown` 中的 `initialize_gme()`/`terminate_gme()`）
       8. `implementation_branches`：源码中的 `if/switch`、早返回、退化路径和算法分支
       9. `numerical_robustness`：平移、缩放、正负号、近奇异条件及有限极值
     - **候选缺口（`candidateGaps`）**：每项包含 `gap_id`、`category`、`scenario`、`preconditions`（严格为 `string[]` 数组）、`oracle`、`uncovered_evidence`、`suggestedCaseName` 与 `header_comment`（以`测试`开头的单行中文说明）。
3. **编写并暂存 GoogleTest 代码（`test_stage`）**：
   - **已有测试只读保护**：向已有测试文件追加用例（`mode: "append"`）时，文件中原有的 `TEST` / `TEST_F` / `TEST_P` 只作为定位锚点（`anchor`），**严禁**修改、删除、重排已有用例或向已有用例添加 `GTEST_SKIP`/断言，**严禁**将已有测试紧邻的前置注释（`/** ... */` 或 `///`）与对应的 `TEST_F` 拆开。
   - **Fixture 选择**：优先复用目标文件中已有的非参数化 `::testing::Test` 夹具（符合 `[Owner_]Module_` 前缀，如 `Base_SafeArrayTest`）；**严禁**将继承 `::testing::TestWithParam` 的参数化夹具用于 `TEST_F`。
   - **`UniqueSymbol` 第一语句规则**：GME 接口测试使用 `TEST_F`，且函数体第一条语句必须为：
     `RecordProperty("UniqueSymbol", "<exact UniqueSymbol>");`
     同一测试用例内只允许出现一次 `RecordProperty("UniqueSymbol", ...)`。
   - **前置中文注释（`header_comment`）**：每个新增 `TEST_F` 上方紧邻编写单行中文注释（以`测试`开头说明被测对象与场景，不含编号或换行）。
   - **Oracle 与断言规范**：
     - **GME/ACIS 差分场景**：对相同合法输入调用 GME 与 ACIS 接口，优先复用文件内已有的 `EXPECT_TRUE(same_acis_gme(gme_result, acis_result, ...))` 或对比双方 `outcome` / 输出参数 / 几何属性，**禁止**把单次探测所得的 ACIS 数值写死代替运行时比较。
     - **纯单侧/模块单元场景**：使用 `EXPECT_EQ`、`EXPECT_NE`、`EXPECT_TRUE`、`EXPECT_FALSE`、`EXPECT_DOUBLE_EQ`、`EXPECT_NEAR`、`EXPECT_THROW` 等真实断言，禁止空测试体或无意义的 `EXPECT_TRUE(true)`。
   - **路径与编码规范**：严禁硬编码本机绝对路径（需读取测试数据时使用 `std::filesystem::path(TEST_DATA_PATH)`）；保持原文件 UTF-8 编码与换行符。
4. **审阅与落盘（`test_review` / `test_apply`）**：
   - 调用 `test_review({ draft_id })` 展示统一 Diff、`addedCases`、`gtestFilter` 以及 `clang -fsyntax-only` 语法冒烟结果。
   - 需要写入工作区时调用 `test_apply({ draft_id })`（触发一次性审批并在校验源文件/目标文件 SHA 未变后原子写入）。
