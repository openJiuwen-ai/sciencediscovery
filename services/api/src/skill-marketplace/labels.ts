// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { SkillHubLabel } from "@sciencediscovery/schema";

/**
 * The Chinese and English names of the hub's own vocabulary.
 *
 * The hub's catalog names a Skill's discipline, type and hardware by id
 * (`biology`, `know-how`, `npu`) and does not send labels with them, so a
 * reader would see the ids. These tables are the ones the hub's exporter
 * renders the same ids with (`hub/exporter/category-labels.ts` in
 * ScienceDiscovery/sciencediscovery-ops). They are the hub's vocabulary and
 * not ours: when the hub starts serving labels, this copy is the first thing
 * to retire. An id that is missing here is shown as it is and never given an
 * invented label.
 */
export const SKILL_HUB_DOMAIN_LABELS: Readonly<Record<string, SkillHubLabel>> = {
  astronomy: { en: "Astronomy", zh: "天文学" },
  biology: { en: "Biology", zh: "生物学" },
  chemistry_and_materials: { en: "Chemistry and materials", zh: "化学与材料" },
  earth_sciences: { en: "Earth sciences", zh: "地球科学" },
  economics: { en: "Economics", zh: "经济学" },
  electromagnetics: { en: "Electromagnetics", zh: "电磁学" },
  energy: { en: "Energy", zh: "能源" },
  fluid_dynamics: { en: "Fluid dynamics", zh: "流体力学" },
  machine_learning: { en: "Machine learning", zh: "机器学习" },
  mathematics: { en: "Mathematics", zh: "数学" },
  medical_and_pharmacy: { en: "Medicine and pharmacy", zh: "医学与药学" },
  quantum: { en: "Quantum", zh: "量子" },
  research_tools: { en: "Research tools", zh: "科研工具" },
};

export const SKILL_HUB_SUBDOMAIN_LABELS: Readonly<Record<string, SkillHubLabel>> = {
  astronomical_analysis: { en: "Astronomical analysis", zh: "天文分析" },
  bioinformatics: { en: "Bioinformatics", zh: "生物信息" },
  cancer_genomics: { en: "Cancer genomics", zh: "癌症基因组" },
  cheminformatics: { en: "Cheminformatics", zh: "化学信息学" },
  clinical: { en: "Clinical medicine", zh: "临床医学" },
  data_analysis_and_processing: { en: "Data analysis and processing", zh: "数据分析与处理" },
  database_and_knowledge: { en: "Databases and knowledge", zh: "数据库与知识" },
  drug_development: { en: "Drug development", zh: "药物研发" },
  economic_analysis: { en: "Economic analysis", zh: "经济分析" },
  electromagnetics: { en: "Electromagnetic simulation", zh: "电磁仿真" },
  energy: { en: "Energy", zh: "能源" },
  fluid_dynamics: { en: "Fluid simulation", zh: "流体仿真" },
  general_tools: { en: "General tools", zh: "通用工具" },
  genomic_medicine: { en: "Genomic medicine", zh: "基因组医学" },
  genomics_and_genetics: { en: "Genomics and genetics", zh: "基因组与遗传" },
  geophysics: { en: "Geophysics", zh: "地球物理" },
  geospatial: { en: "Geospatial", zh: "地理空间" },
  hpc_orchestration: { en: "HPC orchestration", zh: "HPC 编排" },
  machine_learning: { en: "Machine learning", zh: "机器学习" },
  medical_imaging_and__signal_processing: { en: "Medical imaging and signal processing", zh: "医学影像与信号处理" },
  meteorology: { en: "Meteorology", zh: "气象" },
  molecular_dynamics: { en: "Molecular dynamics", zh: "分子动力学" },
  multi_omics_integration: { en: "Multi-omics integration", zh: "多组学整合" },
  numerical_computing: { en: "Numerical computing", zh: "数值计算" },
  protein_and_structure: { en: "Proteins and structure", zh: "蛋白质与结构" },
  quantum: { en: "Quantum computing", zh: "量子计算" },
  quantum_chemistry: { en: "Quantum chemistry", zh: "量子化学" },
  real_world_workstations: { en: "Laboratory workstations", zh: "实验室工作站" },
  scientific_writing: { en: "Scientific writing", zh: "科学写作" },
  transcriptomics_and_sc_omics: { en: "Transcriptomics and single-cell", zh: "转录组与单细胞" },
  visualization_tools: { en: "Visualization", zh: "可视化" },
};

export const SKILL_HUB_TYPE_LABELS: Readonly<Record<string, SkillHubLabel>> = {
  "ai-model": { en: "AI4S model", zh: "AI4S 模型" },
  api: { en: "Data API", zh: "数据 API" },
  "hpc-software": { en: "Domain software", zh: "领域软件" },
  "know-how": { en: "Know-how", zh: "经验方法" },
  "laboratory-automation": { en: "Laboratory automation", zh: "实验室自动化" },
  "python-package": { en: "Domain library", zh: "领域工具库" },
};

export const SKILL_HUB_HARDWARE_LABELS: Readonly<Record<string, SkillHubLabel>> = {
  cpu: { en: "CPU", zh: "CPU" },
  "cpu-gpu": { en: "CPU + GPU", zh: "CPU + GPU" },
  gpu: { en: "GPU", zh: "GPU" },
  "gpu-cpu": { en: "GPU + CPU", zh: "GPU + CPU" },
  npu: { en: "NPU", zh: "NPU" },
};

/** The label for a vocabulary id, or undefined for one the hub has not named. */
export function skillHubLabel(table: Readonly<Record<string, SkillHubLabel>>, id: string | null | undefined): SkillHubLabel | undefined {
  return id ? table[id] : undefined;
}
