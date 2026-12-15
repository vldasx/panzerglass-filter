import json, os, sys
import numpy as np, onnx
from onnx import helper, TensorProto, numpy_helper
root = sys.argv[1]
d = os.path.join(root, 'model', 'bardsai', 'eu-pii-anonimization-multilang-v3')
os.makedirs(os.path.join(d, 'onnx'), exist_ok=True)
words = ['[PAD]','[UNK]','[CLS]','[SEP]','Hallo','Welt','.','ich','bin','Anna','Müller','aus','Berlin',',','x']
vocab = {w:i for i,w in enumerate(words)}
labels = ['O','B-PERSON_NAME','I-PERSON_NAME','B-LOCATION','I-LOCATION']
E = np.zeros((len(words), len(labels)), dtype=np.float32); E[:,0] = 4
E[vocab['Anna']] = [0,6,0,0,0]; E[vocab['Müller']] = [0,0,6,0,0]; E[vocab['Berlin']] = [0,0,0,6,0]
g = helper.make_graph(
  [helper.make_node('Gather', ['emb','input_ids'], ['logits'], axis=0)],
  'fake', [helper.make_tensor_value_info('input_ids', TensorProto.INT64, [1,'n']), helper.make_tensor_value_info('attention_mask', TensorProto.INT64, [1,'n'])],
  [helper.make_tensor_value_info('logits', TensorProto.FLOAT, [1,'n',len(labels)])], [numpy_helper.from_array(E,'emb')])
m = helper.make_model(g, opset_imports=[helper.make_opsetid('',17)]); m.ir_version = 8
onnx.save(m, os.path.join(d,'onnx','model_quantized.onnx'))
json.dump({'model_type':'modernbert','architectures':['ModernBertForTokenClassification'],'id2label':{str(i):l for i,l in enumerate(labels)},'label2id':{l:i for i,l in enumerate(labels)}}, open(os.path.join(d,'config.json'),'w'))
tok = {'version':'1.0','truncation':None,'padding':None,'added_tokens':[{'id':i,'content':w,'single_word':False,'lstrip':False,'rstrip':False,'normalized':False,'special':True} for i,w in enumerate(words[:4])],
 'normalizer':None,'pre_tokenizer':{'type':'BertPreTokenizer'},
 'post_processor':{'type':'TemplateProcessing','single':[{'SpecialToken':{'id':'[CLS]','type_id':0}},{'Sequence':{'id':'A','type_id':0}},{'SpecialToken':{'id':'[SEP]','type_id':0}}],'pair':[],'special_tokens':{'[CLS]':{'id':'[CLS]','ids':[2],'tokens':['[CLS]']},'[SEP]':{'id':'[SEP]','ids':[3],'tokens':['[SEP]']}}},
 'decoder':None,'model':{'type':'WordLevel','vocab':vocab,'unk_token':'[UNK]'}}
json.dump(tok, open(os.path.join(d,'tokenizer.json'),'w'), ensure_ascii=False)
json.dump({'tokenizer_class':'PreTrainedTokenizerFast','cls_token':'[CLS]','sep_token':'[SEP]','unk_token':'[UNK]','pad_token':'[PAD]','model_max_length':8192}, open(os.path.join(d,'tokenizer_config.json'),'w'))
print('ok', d)
