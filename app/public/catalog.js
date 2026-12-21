// Project workflow templates. One stage list per business type.
(function () {
  'use strict';
  const flows = {
    "通用项目": ["立项", "执行", "阻塞", "收尾"],
    "商务标书撰写": ["资格材料", "报价准备", "标书编制", "投标", "评标跟进", "结果"],
    "学习考试": ["学习计划", "课程学习", "模考", "考试", "学习完成"],
    "技术标书撰写": ["投标确认", "材料准备", "标书编制", "投标", "评标跟进", "结果"],
    "💬 AI功能请求": ["需求确认", "功能实现", "部署验证", "交付"],
    "客户方案交流": ["需求调研", "方案编制", "方案交流", "材料跟进", "报价跟进"],
    "POC测试": ["需求确认", "环境准备", "测试验证", "结果沟通"],
    "展厅讲解": ["预约排期", "需求确认", "讲解准备", "现场讲解", "讲解结束"],
    "💅 润色": ["接收原稿", "润色", "交稿"],
    "技术规格": ["调研", "规格编制", "评审", "清单交付"],
    "总结": ["材料收集", "数据核对", "撰写", "提交"],
  };
  const types=Object.freeze(Object.keys(flows));
  const stagesOf=p=>types.includes(p?.type) ? flows[p.type] : [];
  Object.values(flows).forEach(Object.freeze);
  const catalog=Object.freeze({flows:Object.freeze(flows),types,stagesOf});
  if (typeof module !== 'undefined') module.exports = catalog;
  else window.workflowCatalog = catalog;
})();
