import { readFileSync, writeFileSync } from 'node:fs'
let en = readFileSync('README.md', 'utf8')
en = en.replace('- Native audio/video request it complements: <https://github.com/deepseek-ai/deepseek-harness/discussions/15620>', '- Native audio/video request it complements: <https://github.com/deepseek-ai/deepseek-harness/discussions/15620>\n- Plugin announcement (upstream Show Your Plugins!): <https://github.com/deepseek-ai/deepseek-harness/discussions/15667>')
writeFileSync('README.md', en)
let zh = readFileSync('README.zh.md', 'utf8')
zh = zh.replace('- 互补的原生音视频输入需求：<https://github.com/deepseek-ai/deepseek-harness/discussions/15620>', '- 互补的原生音视频输入需求：<https://github.com/deepseek-ai/deepseek-harness/discussions/15620>\n- 插件公告（上游 Show Your Plugins!）：<https://github.com/deepseek-ai/deepseek-harness/discussions/15667>')
writeFileSync('README.zh.md', zh)
console.log('ok')
