import {
  DEFAULT_CARD_MESSAGES,
  ZH_CARD_MESSAGES,
  type CardMessages,
} from 'simple-intelligent-ui/react';

import { isChineseLocale } from './surface-host.ts';

export interface SurfacePluginMessages {
  card: Required<CardMessages>;
  locale: 'zh' | 'en';
  sendFailed: string;
  sendingUnavailable: string;
  alreadySent: string;
  userActivationRequired: string;
  degradedNotice: string;
  redrawButton: string;
  closeImageViewer: string;
  previousImage: string;
  nextImage: string;
  imageViewerLabel: string;
}

export interface DiagramMessages {
  emptySource: string;
}

export function getDiagramMessages(locale: string | undefined): DiagramMessages {
  return {
    emptySource: isChineseLocale(locale)
      ? '无法绘制流程图：源码为空。'
      : 'Unable to draw the diagram: the source is empty.',
  };
}

export function getSurfaceMessages(locale: string | undefined): SurfacePluginMessages {
  if (isChineseLocale(locale)) {
    return {
      card: {
        ...ZH_CARD_MESSAGES,
        submit: '发送',
        submitted: '已发送',
        processing: '发送中…',
      },
      locale: 'zh',
      sendFailed: '发送失败，请稍后重试。',
      sendingUnavailable: '当前无法发送消息。',
      alreadySent: '这条卡片已经发送过了。',
      userActivationRequired: '请点击按钮后再发送。',
      degradedNotice: '这张卡片没有写完整，部分内容可能缺失或无法操作。',
      redrawButton: '让 agent 重画',
      closeImageViewer: '关闭图片预览',
      previousImage: '上一张',
      nextImage: '下一张',
      imageViewerLabel: '图片预览',
    };
  }
  return {
    card: {
      ...DEFAULT_CARD_MESSAGES,
      submit: 'Send',
      submitted: 'Sent',
      processing: 'Sending…',
    },
    locale: 'en',
    sendFailed: 'Could not send your response. Please try again.',
    sendingUnavailable: 'Sending is currently unavailable.',
    alreadySent: 'This card has already been submitted.',
    userActivationRequired: 'Please click the button to send.',
    degradedNotice: 'This card is incomplete; some parts may be missing or unavailable.',
    redrawButton: 'Ask the agent to redraw',
    closeImageViewer: 'Close image preview',
    previousImage: 'Previous image',
    nextImage: 'Next image',
    imageViewerLabel: 'Image preview',
  };
}
