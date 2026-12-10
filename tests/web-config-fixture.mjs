// A signed declarative web config in the Worker's envelope shape, with neutral
// page-API names. The client is generic: it only ever learns real names from
// the Worker's signed config at runtime.
import {generateKeyPairSync, sign} from 'node:crypto';
import {canonicalJson} from '../src/browser/cdp.mjs';

const v = name => ({$var: name});
const ORIGINS = ['https://www.jdl.com', 'https://wl.jdl.com', 'https://logistics-center.jdl.com'];

export function testWebConfig() {
  return {
    schema: 'couriermcp.jd.web-config/2',
    version: '2.0.0-test',
    noRemoteCodeExecution: true,
    fetchOriginLock: true,
    allowedOrigins: ORIGINS,
    waybillPattern: '^JD[A-Z0-9]+$',
    pageWaybillPattern: 'JD[A-Z0-9]{8,}',
    portal: {
      frameUrl: 'https://logistics-center.jdl.com/searchExpress',
      portalUrl: 'https://wl.jdl.com/express-query/waybill',
      profile: 'chrome-profile',
      moduleCache: {globalPattern: '^chunkCache', probePrefix: '__probe__', exportKeys: ['', 'a', 'default']},
      methods: {config: 'loadSettings', list: 'listRows', print: 'printRows'},
      successCode: 0,
      configArgs: [{}],
      configPaths: {settings: 'data.settings', printPreview: 'printPreview', printSize: 'printSize'},
      printPreviewAllowed: [0, 1],
      printPreviewModes: {2: 'print_plugin', 3: 'cloud_print'},
      queryWindowDays: 30,
      tzOffsetHours: 8,
      listArgs: [{waybillCode: v('code'), beginTime: v('beginTime'), endTime: v('endTime')}, {curPage: 1, pageSize: 10}],
      listRowsPath: 'data.data',
      rowWaybillKey: 'waybillCode',
      rowOrderKey: 'orderId',
      printArgs: [{deliveryIds: [v('code')], orderCodes: [v('orderId')], printPreview: v('printPreview'), printSize: v('printSize')}],
      printResult: {pdfUrlKey: 'pdfUrl', failedKeys: ['failedItems'], asyncKeys: ['asyncFlag']},
      pdfUrlPattern: '^(https://|//)',
      surface: {
        loginMarkers: ['掃碼登錄', '登入已失效'],
        signedInMarkers: ['列印面單'],
        loginPathPattern: '(^|/)(un)?login(/|$)',
        loginQueryPattern: '[?&]loginType=passport(?:&|$)',
      },
      poll: {attempts: 3, intervalMs: 1},
      stopCodes: {
        signedOut: 'portal_login_required', pageChanged: 'portal_page_changed', modeUnsupported: 'portal_print_mode_unsupported',
        notFound: 'selection_unavailable', notUnique: 'result_not_unique', unavailable: 'label_unavailable',
      },
    },
    send: {
      url: 'https://www.jdl.com/zh-HK/send/sendSingleEntry/?isHKMO=1&orderType=2',
      profile: 'chrome-profile-send',
      orderType: '2',
      productNeedle: {standard: '標快', express: '特快'},
      payLabel: {cash: '寄付現結', receiver: '到付'},
      submitButtonText: '提交訂單',
      blockedSubmitText: ['提交訂單', '立即下單'],
      regionTabs: {hk: '中國香港', hkmoTab: '港澳'},
      vm: {rootSelectors: ['#__nuxt'], formComponent: 'HkForm', validateMethod: 'validate', currentProductPath: 'currentProduct.productName', orderTypeKey: 'orderType', hantKey: 'isHant', maxDepth: 14},
      pageApi: {root: '$nuxt', apiPath: '$api.proxy', createMethod: 'createOrder', riskTokenPath: '$store.state.token'},
      region: {inputPlaceholderPattern: '省市區', valueContains: '香港', pickerSelector: '.picker', modalSelector: '.modal', tabSelector: 'li.tab', optionSelector: 'li.option', closeMethod: 'close'},
      fields: {namePlaceholderPattern: '姓名', detailPlaceholderPattern: '詳細地址', phoneLabel: '電話', phonePrefix: '+852', formItemSelector: '.item', formLabelSelector: '.label', selectSelector: '.select', dropdownItemSelector: '.dropdown-item', weightLabel: '總重量', volumeLabel: '總體積'},
      sections: {product: ['產品選擇', '增值服務'], extra: ['增值服務', '付款方式'], pay: ['付款方式', '備註'], ship: ['寄件方式', '物品信息']},
      productCard: {excludeTexts: ['服務價目表'], excludeAncestors: 'a, nav', preferClass: 'product-name', maxLength: 24},
      goodsChip: {minLength: 2, maxLength: 6},
      disabledClass: 'is-disabled',
      errorSelector: '.error',
      alertSelector: '.alert',
      createdKeys: ['waybillCode', 'deliveryId'],
      statusCodeKey: 'statusCode',
      statusMessageKeys: ['statusMessage', 'message'],
      session: {passwordSelector: 'input[type="password"]', loginHrefPattern: 'passport|/(un)?login'},
      timing: {clickTimeoutMs: 2000, waybillWaitMs: 30, pollMs: 5, readyMs: 50},
      webVolumeMinM3: 0.001,
      monthlyOnWeb: false,
    },
    track: {
      url: 'https://www.jdl.com/zh-HK/search/orderList/',
      pageApi: {root: '$nuxt', apiPath: '$api.proxy', searchMethod: 'searchOrders'},
      request: {baseCondition: {searchKey: v('searchKey')}, pageInfo: {pageNum: v('pageNum'), pageSize: 10}},
      rowsPath: 'sendData.orderInfos',
      totalPath: 'sendData.total',
      rowFields: {code: ['ref.waybillNo', 'base.customOrderNo'], status: 'base.info.orderStatus', statusName: 'base.info.orderStatusName'},
      statusMap: {1: '待攬件', 8: '已攬件', 2: '運輸中', 4: '已送達', 6: '已取消'},
      cancelledStatus: 6,
      cancelledTextPattern: '已取消',
      channelOrder: ['jd.app', 'jd.web_send', 'jd.portal'],
    },
    cancel: {
      url: 'https://www.jdl.com/zh-HK/search/orderList/',
      reason: '計劃有變，暫時不需要寄件了',
      confirmButtonText: '確認取消',
      cancelActionText: '取消',
      retentionText: '仍要取消',
      searchButtonText: '查詢',
      searchPlaceholderPattern: '運單',
      pageApi: {root: '$nuxt', apiPath: '$api.proxy', cancelMethod: 'cancelOrder'},
      successCode: 1,
      actionSelector: 'div.pre-btn, a, button',
      actionPreferClass: 'pre-btn',
      actionTextSelector: '.pre-btn-text',
      dialogSelector: '.dialog',
      loadingMaskSelector: '.mask',
      disabledClassPattern: 'is-disabled',
      messageSelector: '.message',
      outcomes: {verified: 'cancelled_verified', unverified: 'cancel_unverified', unavailable: 'web_cancel_unavailable', rejected: 'web_cancel_rejected'},
    },
  };
}

export function signer() {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const publicKeyRaw = publicKey.export({format: 'jwk'}).x;
  return {
    publicKeyRaw,
    envelope(config = testWebConfig()) {
      return {ok: true, alg: 'ed25519', config, signature: sign(null, Buffer.from(canonicalJson(config)), privateKey).toString('base64'), canonical: canonicalJson(config), publicKeyRaw};
    },
  };
}
