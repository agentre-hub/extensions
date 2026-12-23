export interface DiagramMessages {
  emptySource: string;
}

export function isChineseLocale(locale: string | undefined): boolean {
  return Boolean(locale && locale.toLowerCase().startsWith('zh'));
}

export function getDiagramMessages(locale: string | undefined): DiagramMessages {
  if (isChineseLocale(locale)) {
    return {
      emptySource: '无法绘制流程图：源码为空。',
    };
  }
  return {
    emptySource: 'Unable to draw the diagram: the source is empty.',
  };
}
