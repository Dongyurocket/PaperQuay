const labels: Record<string, [string, string]> = {
  text: ['正文', 'Text'], paragraph: ['段落', 'Paragraph'], title: ['标题', 'Heading'],
  list: ['列表', 'List'], image: ['图', 'Figure'], chart: ['图表', 'Chart'], table: ['表格', 'Table'],
  caption: ['题注', 'Caption'], image_caption: ['图题', 'Figure caption'], table_caption: ['表题', 'Table caption'],
  equation: ['公式', 'Equation'], inline_equation: ['行内公式', 'Inline equation'], interline_equation: ['独立公式', 'Display equation'],
  code: ['代码', 'Code'], algorithm: ['算法', 'Algorithm'],
  page_header: ['页眉', 'Page header'], page_footer: ['页脚', 'Page footer'], page_number: ['页码', 'Page number'],
  image_footnote: ['图注', 'Figure note'], table_footnote: ['表注', 'Table note'],
  chart_caption: ['图表题注', 'Chart caption'], chart_footnote: ['图表注释', 'Chart note'],
  code_caption: ['代码题注', 'Code caption'], code_footnote: ['代码注释', 'Code note'],
  algorithm_caption: ['算法题注', 'Algorithm caption'], reference: ['参考文献', 'Reference'],
  page_footnote: ['脚注', 'Footnote'], page_aside_text: ['旁注', 'Marginal note'],
};

export function blockTypeLabel(type: string, l: (zh: string, en: string) => string) {
  const key = type.toLowerCase();
  return Object.prototype.hasOwnProperty.call(labels, key) ? l(...labels[key]) : l('内容块', 'Content block');
}

export function askAboutBlockLabel(type: string | undefined, l: (zh: string, en: string) => string) {
  if (type === 'table') return l('问此表', 'Ask about table');
  if (type === 'image' || type === 'chart') return l('问此图', 'Ask about figure');
  if (type?.toLowerCase().includes('equation')) return l('问此公式', 'Ask about equation');
  return l('问此段', 'Ask about passage');
}
